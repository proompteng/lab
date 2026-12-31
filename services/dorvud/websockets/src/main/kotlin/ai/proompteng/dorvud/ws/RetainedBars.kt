package ai.proompteng.dorvud.ws

import ai.proompteng.dorvud.platform.Envelope
import ai.proompteng.dorvud.platform.KafkaConsumerSettings
import ai.proompteng.dorvud.platform.KafkaProducerSettings
import ai.proompteng.dorvud.platform.LATEST_REST_SOURCE
import ai.proompteng.dorvud.platform.toProperties
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runInterruptible
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import mu.KotlinLogging
import org.apache.kafka.clients.consumer.CloseOptions
import org.apache.kafka.clients.consumer.Consumer
import org.apache.kafka.clients.consumer.ConsumerConfig
import org.apache.kafka.clients.consumer.ConsumerRecord
import org.apache.kafka.clients.consumer.KafkaConsumer
import org.apache.kafka.common.TopicPartition
import org.apache.kafka.common.errors.InterruptException
import java.time.Duration
import java.time.format.DateTimeParseException
import java.time.temporal.ChronoUnit
import java.util.Properties

private val logger = KotlinLogging.logger {}
private val timestampAllowance = Duration.ofMinutes(5)
private val barReadTimeout = Duration.ofSeconds(20)
private val barPollInterval = Duration.ofMillis(250)
private const val MAX_RETAINED_BAR_RECORDS = 500_000
private const val RECOVERY_MAX_POLL_RECORDS = 500
private val barChannels = setOf("bars", "updatedBars")
private val barSources = setOf("ws", "rest", LATEST_REST_SOURCE)
private val sipProvenanceFields = listOf("delay_class", "universe_id", "universe_symbol_hash")

internal data class BarRecoverySourceIdentity(
  val topic: String,
  val feed: String,
  val equityFeed: EquityFeed?,
  val sipUniverse: MarketDataUniverseContract?,
)

internal fun recoveryConsumerProperties(
  kafka: KafkaProducerSettings,
  clientSuffix: String,
): Properties =
  KafkaConsumerSettings(
    bootstrapServers = kafka.bootstrapServers,
    groupId = "",
    clientId = "${kafka.clientId}-$clientSuffix",
    maxPollRecords = RECOVERY_MAX_POLL_RECORDS,
    autoOffsetReset = "none",
    securityProtocol = kafka.securityProtocol,
    auth = kafka.auth,
    tls = kafka.tls,
  ).toProperties().apply {
    remove(ConsumerConfig.GROUP_ID_CONFIG)
    put(ConsumerConfig.ISOLATION_LEVEL_CONFIG, "read_committed")
    put(ConsumerConfig.REQUEST_TIMEOUT_MS_CONFIG, kafka.requestTimeoutMs)
    put(ConsumerConfig.DEFAULT_API_TIMEOUT_MS_CONFIG, kafka.requestTimeoutMs)
  }

internal fun buildRecoveryConsumer(
  config: ForwarderConfig,
  clientSuffix: String,
): Consumer<String, String> = KafkaConsumer(recoveryConsumerProperties(config.kafka, clientSuffix))

internal fun normalizeRetainedSipEnvelope(
  wire: JsonObject,
  sipUniverse: MarketDataUniverseContract?,
): JsonObject? =
  if (sipUniverse == null) {
    if (sipProvenanceFields.any { it in wire }) null else wire
  } else {
    if (wire["universe_id"] != JsonPrimitive(sipUniverse.id) ||
      wire["universe_symbol_hash"] != JsonPrimitive(sipUniverse.symbolHash)
    ) {
      null
    } else {
      val delayClass = wire["delay_class"] as? JsonPrimitive
      require("delayClass" !in wire && delayClass?.isString == true) { "Invalid SIP delay class" }
      JsonObject(wire - sipProvenanceFields + ("delayClass" to requireNotNull(delayClass)))
    }
  }

private fun AlpacaBar.hasValidPricesAndVolume(): Boolean =
  listOf(open, high, low, close).all { it.isFinite() && it > 0 } &&
    volume.isFinite() && volume >= 0 &&
    high >= maxOf(open, close, low) && low <= minOf(open, close, high) &&
    (vwap == null || (vwap.isFinite() && vwap > 0)) && (tradeCount == null || tradeCount >= 0)

private fun decodeRetainedBar(
  record: ConsumerRecord<String, String>,
  source: BarRecoverySourceIdentity,
  window: AlpacaBarsBackfillWindow,
  symbols: Set<String>,
  json: Json,
): DeliveredBar? {
  val raw = record.value() ?: return null
  val wire = json.parseToJsonElement(raw) as? JsonObject ?: throw IllegalArgumentException("Invalid bar envelope")
  val normalized = normalizeRetainedSipEnvelope(wire, source.sipUniverse) ?: return null

  // Updates and ordinary bars share the same payload fields; the channel selects the message type.
  val envelope = json.decodeFromJsonElement(Envelope.serializer(AlpacaBar.serializer()), normalized)
  if (envelope.version < 2 || !envelope.isFinal || envelope.provider != "alpaca" || envelope.feed != source.feed) return null
  if (envelope.channel !in barChannels || envelope.source !in barSources || envelope.symbol !in symbols) return null
  if (envelope.delayClass != source.equityFeed?.let { marketDataDelayClass(it, envelope.channel).id }) return null

  val eventAt = envelope.eventTs
  if (eventAt < window.start || eventAt >= window.end) return null
  val expectedType = if (envelope.channel == "updatedBars") "u" else "b"
  val payloadType = (wire["payload"] as? JsonObject)?.get("T")
  val bar = envelope.payload
  require(payloadType == null || payloadType == JsonPrimitive(expectedType)) { "Invalid bar message type" }
  require(record.key() == null || record.key() == envelope.symbol) { "Invalid bar partition key" }
  require(bar.symbol == envelope.symbol && parseAlpacaEventInstant(bar.timestamp) == eventAt) { "Mismatched bar identity" }
  require(eventAt == eventAt.truncatedTo(ChronoUnit.MINUTES)) { "Unaligned bar minute" }
  require(source.equityFeed == null || envelope.marketSession == classifyMarketSession(eventAt).id) { "Mismatched bar session" }
  require(bar.hasValidPricesAndVolume()) { "Invalid bar market payload" }
  return DeliveredBar(
    BarIdentity(envelope.symbol, eventAt),
    BarMarketPayload.from(bar),
    BarRevision(envelope.ingestTs, record.partition(), record.offset()),
  )
}

internal suspend fun readRetainedBarsForRecovery(
  consumerFactory: () -> Consumer<String, String>,
  source: BarRecoverySourceIdentity,
  window: AlpacaBarsBackfillWindow,
  symbols: Set<String>,
  json: Json,
  maxRecords: Int = MAX_RETAINED_BAR_RECORDS,
  pollPacingMs: Long = 5L,
): Map<BarIdentity, DeliveredBar> =
  runInterruptible {
    val started = System.nanoTime()
    val consumer = consumerFactory()
    try {
      readRetainedBars(consumer, source, window, symbols, json, maxRecords, pollPacingMs) {
        val remaining = barReadTimeout.toNanos() - (System.nanoTime() - started)
        check(remaining > 0) { "Retained bar read timed out" }
        Duration.ofNanos(remaining)
      }
    } catch (error: InterruptException) {
      throw CancellationException("Retained bar read interrupted").apply { initCause(error) }
    } catch (_: InterruptedException) {
      Thread.currentThread().interrupt()
      throw CancellationException("Retained bar read interrupted")
    } finally {
      val interrupted = Thread.interrupted()
      try {
        consumer.close(CloseOptions.timeout(Duration.ofSeconds(1)))
      } finally {
        if (interrupted) Thread.currentThread().interrupt()
      }
    }
  }

private fun readRetainedBars(
  consumer: Consumer<String, String>,
  source: BarRecoverySourceIdentity,
  window: AlpacaBarsBackfillWindow,
  symbols: Set<String>,
  json: Json,
  maxRecords: Int,
  pollPacingMs: Long,
  remaining: () -> Duration,
): Map<BarIdentity, DeliveredBar> {
  val partitions =
    consumer.partitionsFor(source.topic, remaining()).map { TopicPartition(source.topic, it.partition()) }
  check(partitions.isNotEmpty()) { "No Kafka partitions for ${source.topic}" }
  val beginnings = consumer.beginningOffsets(partitions, remaining())
  val ends = consumer.endOffsets(partitions, remaining())
  val nonEmpty = partitions.filter { beginnings.getValue(it) < ends.getValue(it) }
  if (nonEmpty.isEmpty()) return emptyMap()

  val since = (window.start.toEpochMilli() - timestampAllowance.toMillis()).coerceAtLeast(0L)
  val offsets = consumer.offsetsForTimes(nonEmpty.associateWith { since }, remaining())
  val starts =
    offsets
      .mapNotNull { (partition, offset) ->
        val end = ends.getValue(partition)
        val start = offset?.offset()?.coerceAtLeast(beginnings.getValue(partition)) ?: end
        if (start < end) partition to start else null
      }.toMap()
  if (starts.isEmpty()) return emptyMap()
  val records =
    starts.entries.sumOf { (partition, start) ->
      (ends.getValue(partition) - start).coerceAtMost(maxRecords.toLong() + 1)
    }
  check(records <= maxRecords) { "Retained bar read exceeds $maxRecords records" }

  consumer.assign(starts.keys)
  starts.forEach(consumer::seek)
  val pending = starts.keys.toMutableSet()
  val bars = mutableMapOf<BarIdentity, DeliveredBar>()
  var invalid = 0
  while (pending.isNotEmpty()) {
    val polled = consumer.poll(minOf(barPollInterval, remaining()))
    for (record in polled) {
      val partition = TopicPartition(record.topic(), record.partition())
      if (partition !in pending || record.offset() >= ends.getValue(partition)) continue
      val bar =
        try {
          decodeRetainedBar(record, source, window, symbols, json)
        } catch (_: IllegalArgumentException) {
          invalid++
          null
        } catch (_: DateTimeParseException) {
          invalid++
          null
        }
      if (bar != null) bars.merge(bar.identity, bar, ::newerBar)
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
  if (invalid > 0) logger.warn { "Skipped $invalid malformed retained bars from ${source.topic}" }
  return bars
}
