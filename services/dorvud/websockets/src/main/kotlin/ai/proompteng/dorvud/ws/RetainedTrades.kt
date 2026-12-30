package ai.proompteng.dorvud.ws

import ai.proompteng.dorvud.platform.Envelope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runInterruptible
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import mu.KotlinLogging
import org.apache.kafka.clients.consumer.CloseOptions
import org.apache.kafka.clients.consumer.Consumer
import org.apache.kafka.clients.consumer.ConsumerRecord
import org.apache.kafka.common.TopicPartition
import org.apache.kafka.common.errors.InterruptException
import java.time.Duration
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeParseException

private val logger = KotlinLogging.logger {}
private val tradeSessionZoneId: ZoneId = ZoneId.of("America/New_York")
private val tradeReadTimeout = Duration.ofSeconds(15)
private val tradePollInterval = Duration.ofMillis(250)
private const val MAX_RETAINED_TRADE_RECORDS = 100_000
private val continuousTradeSources = setOf("ws", "rest")

internal class BoundedTradeIdentitySet(
  private val maxEntries: Int,
) {
  init {
    require(maxEntries > 0) { "maxEntries must be > 0" }
  }

  private val entries = LinkedHashSet<TradeIdentity>()

  @Synchronized
  fun add(identity: TradeIdentity): Boolean {
    if (identity in entries) return false
    entries.add(identity)
    while (entries.size > maxEntries) {
      val oldest = entries.iterator()
      if (!oldest.hasNext()) break
      oldest.next()
      oldest.remove()
    }
    return true
  }

  @Synchronized
  operator fun contains(identity: TradeIdentity): Boolean = identity in entries

  @Synchronized
  fun size(): Int = entries.size

  @Synchronized
  fun clear() {
    entries.clear()
  }
}

internal data class TradeIdentity(
  val symbol: String,
  val tradeId: Long?,
  val tradingDate: LocalDate?,
  val eventAt: Instant?,
  val priceBits: Long,
  val sizeBits: Long,
  val exchange: String?,
  val conditions: List<String>,
) {
  companion object {
    fun from(trade: AlpacaTrade): TradeIdentity? {
      val symbol = trade.symbol.trim().uppercase()
      if (symbol.isEmpty()) return null
      val eventAt = parseAlpacaEventInstant(trade.timestamp) ?: return null
      val normalizedExchange =
        trade.exchange
          ?.trim()
          ?.uppercase()
          ?.takeIf { it.isNotEmpty() }
      if (trade.id != null) {
        return TradeIdentity(
          symbol = symbol,
          tradeId = trade.id,
          tradingDate = eventAt.atZone(tradeSessionZoneId).toLocalDate(),
          eventAt = null,
          priceBits = 0L,
          sizeBits = 0L,
          exchange = normalizedExchange,
          conditions = emptyList(),
        )
      }
      return TradeIdentity(
        symbol = symbol,
        tradeId = null,
        tradingDate = null,
        eventAt = eventAt,
        priceBits = normalizeZero(trade.price).toRawBits(),
        sizeBits = normalizeZero(trade.size).toRawBits(),
        exchange = normalizedExchange,
        conditions = trade.conditions.orEmpty(),
      )
    }

    private fun normalizeZero(value: Double): Double = if (value == 0.0) 0.0 else value
  }
}

internal data class TradeRecoverySourceIdentity(
  val topic: String,
  val feed: String,
  val equityFeed: EquityFeed?,
  val sipUniverse: MarketDataUniverseContract?,
)

internal data class RetainedTradesSeed(
  val knownTradesBySymbol: Map<String, Set<TradeIdentity>> = emptyMap(),
  val scannedRecords: Int = 0,
) {
  fun isKnown(trade: AlpacaTrade): Boolean {
    val identity = TradeIdentity.from(trade) ?: return false
    return knownTradesBySymbol[identity.symbol]?.contains(identity) == true
  }
}

private data class DecodedRetainedTrade(
  val symbol: String,
  val identity: TradeIdentity,
)

private fun decodeRetainedTrade(
  record: ConsumerRecord<String, String>,
  source: TradeRecoverySourceIdentity,
  lookbackWindow: AlpacaBarsBackfillWindow,
  symbols: Set<String>,
  json: Json,
): DecodedRetainedTrade? {
  val raw = record.value() ?: return null
  val wire = json.parseToJsonElement(raw) as? JsonObject ?: throw IllegalArgumentException("Invalid trade envelope")
  val normalized = normalizeRetainedSipEnvelope(wire, source.sipUniverse) ?: return null

  val envelope = json.decodeFromJsonElement(Envelope.serializer(AlpacaTrade.serializer()), normalized)
  if (envelope.version < 2 || !envelope.isFinal || envelope.provider != "alpaca" || envelope.feed != source.feed) return null
  // Strictly exclude LATEST_REST_SOURCE so 1s point samples never mask missing continuous trades.
  if (envelope.channel != "trades" || envelope.source !in continuousTradeSources || envelope.symbol !in symbols) return null
  if (envelope.delayClass != source.equityFeed?.let { marketDataDelayClass(it, "trades").id }) return null

  val eventAt = envelope.eventTs
  if (eventAt < lookbackWindow.start || eventAt > lookbackWindow.end) return null
  val payloadType = (wire["payload"] as? JsonObject)?.get("T")
  val trade = envelope.payload
  require(payloadType == null || payloadType == JsonPrimitive("t")) { "Invalid trade message type" }
  require(record.key() == null || record.key() == envelope.symbol) { "Invalid trade partition key" }
  require(trade.symbol == envelope.symbol && parseAlpacaEventInstant(trade.timestamp) == eventAt) { "Mismatched trade identity" }
  require(trade.price.isFinite() && trade.price > 0 && trade.size.isFinite() && trade.size > 0) { "Invalid trade payload" }
  val identity = TradeIdentity.from(trade) ?: return null
  return DecodedRetainedTrade(envelope.symbol, identity)
}

internal suspend fun readRetainedTradesForRecovery(
  consumerFactory: () -> Consumer<String, String>,
  source: TradeRecoverySourceIdentity,
  lookbackWindow: AlpacaBarsBackfillWindow,
  symbols: Set<String>,
  json: Json,
  maxRecords: Int = MAX_RETAINED_TRADE_RECORDS,
  pollPacingMs: Long = 5L,
): RetainedTradesSeed =
  runInterruptible {
    val started = System.nanoTime()
    val consumer = consumerFactory()
    try {
      readRetainedTrades(consumer, source, lookbackWindow, symbols, json, maxRecords, pollPacingMs) {
        val remaining = tradeReadTimeout.toNanos() - (System.nanoTime() - started)
        check(remaining > 0) { "Retained trade read timed out" }
        Duration.ofNanos(remaining)
      }
    } catch (error: InterruptException) {
      throw CancellationException("Retained trade read interrupted").apply { initCause(error) }
    } catch (_: InterruptedException) {
      Thread.currentThread().interrupt()
      throw CancellationException("Retained trade read interrupted")
    } finally {
      val interrupted = Thread.interrupted()
      try {
        consumer.close(CloseOptions.timeout(Duration.ofSeconds(1)))
      } finally {
        if (interrupted) Thread.currentThread().interrupt()
      }
    }
  }

private fun readRetainedTrades(
  consumer: Consumer<String, String>,
  source: TradeRecoverySourceIdentity,
  lookbackWindow: AlpacaBarsBackfillWindow,
  symbols: Set<String>,
  json: Json,
  maxRecords: Int,
  pollPacingMs: Long,
  remaining: () -> Duration,
): RetainedTradesSeed {
  if (symbols.isEmpty()) return RetainedTradesSeed()
  val partitions =
    consumer.partitionsFor(source.topic, remaining()).map { TopicPartition(source.topic, it.partition()) }
  check(partitions.isNotEmpty()) { "No Kafka partitions for ${source.topic}" }
  val beginnings = consumer.beginningOffsets(partitions, remaining())
  val ends = consumer.endOffsets(partitions, remaining())
  val nonEmpty = partitions.filter { beginnings.getValue(it) < ends.getValue(it) }
  if (nonEmpty.isEmpty()) return RetainedTradesSeed()

  val sinceMs = lookbackWindow.start.toEpochMilli().coerceAtLeast(0L)
  val offsets = consumer.offsetsForTimes(nonEmpty.associateWith { sinceMs }, remaining())
  val starts =
    offsets
      .mapNotNull { (partition, offset) ->
        val end = ends.getValue(partition)
        val start = offset?.offset()?.coerceAtLeast(beginnings.getValue(partition)) ?: end
        if (start < end) partition to start else null
      }.toMap()
  if (starts.isEmpty()) return RetainedTradesSeed()

  // Water-fill budget across partitions so quiet partitions keep full coverage while busy partitions keep their tail.
  val sorted = starts.entries.sortedBy { (partition, start) -> ends.getValue(partition) - start }
  val cappedStarts = mutableMapOf<TopicPartition, Long>()
  var remainingBudget = maxRecords.toLong()
  for ((idx, entry) in sorted.withIndex()) {
    val partition = entry.key
    val start = entry.value
    val end = ends.getValue(partition)
    val available = end - start
    val partitionsLeft = (sorted.size - idx).toLong()
    val share = remainingBudget / partitionsLeft
    val take = minOf(available, share)
    if (take > 0) {
      cappedStarts[partition] = end - take
      remainingBudget -= take
    }
  }
  if (cappedStarts.isEmpty()) return RetainedTradesSeed()
  if (cappedStarts.any { (partition, start) -> start != starts.getValue(partition) } || cappedStarts.size < starts.size) {
    logger.warn {
      "Retained trade scan exceeded $maxRecords records for topic=${source.topic}; tail-capping partitions"
    }
  }

  val knownTradesBySymbol = mutableMapOf<String, MutableSet<TradeIdentity>>()
  var scannedRecords = 0
  var invalid = 0

  consumer.assign(cappedStarts.keys)
  // Kafka 4.1 retains paused state across unchanged manual assignments; resume before seeking.
  consumer.resume(cappedStarts.keys)
  cappedStarts.forEach(consumer::seek)
  val pending = cappedStarts.keys.toMutableSet()
  while (pending.isNotEmpty()) {
    val polled = consumer.poll(minOf(tradePollInterval, remaining()))
    for (record in polled) {
      val partition = TopicPartition(record.topic(), record.partition())
      if (partition !in pending || record.offset() >= ends.getValue(partition)) continue
      scannedRecords++
      val decoded =
        try {
          decodeRetainedTrade(record, source, lookbackWindow, symbols, json)
        } catch (_: IllegalArgumentException) {
          invalid++
          null
        } catch (_: DateTimeParseException) {
          invalid++
          null
        }
      if (decoded != null) {
        knownTradesBySymbol.computeIfAbsent(decoded.symbol) { mutableSetOf() }.add(decoded.identity)
      }
    }
    val finished = pending.filter { consumer.position(it, remaining()) >= ends.getValue(it) }
    if (finished.isNotEmpty()) {
      consumer.pause(finished)
      pending.removeAll(finished.toSet())
    }
    if (pollPacingMs > 0 && !polled.isEmpty && pending.isNotEmpty()) {
      Thread.sleep(pollPacingMs)
    }
  }

  if (invalid > 0) logger.warn { "Skipped $invalid malformed retained trades from ${source.topic}" }
  return RetainedTradesSeed(
    knownTradesBySymbol = knownTradesBySymbol.mapValues { (_, values) -> values.toSet() },
    scannedRecords = scannedRecords,
  )
}
