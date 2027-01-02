package ai.proompteng.dorvud.ta.flink

import ai.proompteng.dorvud.platform.Envelope
import ai.proompteng.dorvud.platform.LATEST_REST_SOURCE
import ai.proompteng.dorvud.ta.stream.MicroBarPayload
import ai.proompteng.dorvud.ta.stream.TradePayload
import kotlinx.serialization.json.Json
import org.apache.flink.api.common.eventtime.SerializableTimestampAssigner
import org.apache.flink.api.common.eventtime.Watermark
import org.apache.flink.api.common.eventtime.WatermarkGenerator
import org.apache.flink.api.common.eventtime.WatermarkGeneratorSupplier
import org.apache.flink.api.common.eventtime.WatermarkOutput
import org.apache.flink.api.common.eventtime.WatermarkStrategy
import org.apache.flink.api.common.functions.OpenContext
import org.apache.flink.api.common.functions.RichFlatMapFunction
import org.apache.flink.metrics.Counter
import org.apache.flink.util.Collector
import java.io.Serializable
import java.time.Instant

internal data class RecordedTrade(
  val envelope: Envelope<TradePayload>,
  val topic: String,
  val partition: Int,
  val offset: Long,
) : Serializable

private val ACCEPTED_TRADE_SOURCES: Set<String> = setOf("ws", "rest", LATEST_REST_SOURCE, "latest_rest")
private val FAILOVER_TRADE_SOURCES: Set<String> = setOf(LATEST_REST_SOURCE, "latest_rest")

internal class ParseRecordedTrade : RichFlatMapFunction<ArchiveKafkaRecord, RecordedTrade>() {
  private lateinit var rejected: Counter

  @Transient private lateinit var json: Json

  override fun open(openContext: OpenContext) {
    rejected = runtimeContext.metricGroup.counter("trades_parse_failures")
    json = Json { ignoreUnknownKeys = true }
  }

  override fun flatMap(
    value: ArchiveKafkaRecord,
    out: Collector<RecordedTrade>,
  ) {
    val envelope =
      try {
        json.decodeFromString(Envelope.serializer(TradePayload.serializer()), value.value)
      } catch (_: IllegalArgumentException) {
        rejected.inc()
        return
      }
    val normalizedSource = envelope.source.trim().lowercase()
    if (!envelope.isFinal || normalizedSource !in ACCEPTED_TRADE_SOURCES) {
      rejected.inc()
      return
    }
    val trade = envelope.payload
    if (!trade.p.isFinite() || trade.p <= 0 || !trade.s.isFinite() || trade.s <= 0 || envelope.eventTs != trade.t) {
      rejected.inc()
      return
    }
    out.collect(RecordedTrade(envelope, value.topic, value.partition, value.offset))
  }
}

internal data class EventTimeTradeBucket(
  val trades: MutableList<RecordedTrade> = ArrayList(),
) : Serializable {
  @Transient private var sourceIndex: MutableMap<TradeSourceKey, RecordedTrade>? = null

  fun add(incoming: RecordedTrade): EventTimeTradeBucket {
    val index = sourceIndex ?: trades.associateByTo(HashMap()) { it.sourceKey() }.also { sourceIndex = it }
    val key = incoming.sourceKey()
    val existing = index[key]
    if (existing != null) {
      require(existing == incoming) { "conflicting immutable trade source record" }
      return this
    }
    require(
      trades.isEmpty() || trades
        .first()
        .envelope.payload.t.epochSecond == incoming.envelope.payload.t.epochSecond,
    ) {
      "mixed microbar windows"
    }
    trades.add(incoming)
    index[key] = incoming
    return this
  }

  fun payload(): MicroBarPayload {
    require(trades.isNotEmpty()) { "empty microbar bucket" }
    val ordered = deduplicatedOrderedTrades()
    val values = ordered.map { it.envelope.payload }
    val volume = values.sumOf { it.s }
    return MicroBarPayload(
      o = values.first().p,
      h = values.maxOf { it.p },
      l = values.minOf { it.p },
      c = values.last().p,
      v = volume,
      vwap = values.sumOf { it.p * it.s } / volume,
      count = values.size.toLong(),
      t = Instant.ofEpochSecond(values.first().t.epochSecond + 1),
    )
  }

  private fun deduplicatedOrderedTrades(): List<RecordedTrade> {
    val sorted = trades.sortedWith(compareBy({ it.envelope.payload.t }, { it.topic }, { it.partition }, { it.offset }))
    if (sorted.none { it.isFailoverLatestRest() }) return sorted
    val continuous = ArrayList<RecordedTrade>(sorted.size)
    val failover = ArrayList<RecordedTrade>()
    for (trade in sorted) {
      if (trade.isFailoverLatestRest()) {
        failover.add(trade)
      } else {
        continuous.add(trade)
      }
    }
    val seen = HashSet<TradeFingerprint>(sorted.size)
    for (trade in continuous) {
      seen.add(trade.fingerprint())
    }
    val kept = ArrayList<RecordedTrade>(sorted.size)
    kept.addAll(continuous)
    for (trade in failover) {
      if (seen.add(trade.fingerprint())) {
        kept.add(trade)
      }
    }
    return kept.sortedWith(compareBy({ it.envelope.payload.t }, { it.topic }, { it.partition }, { it.offset }))
  }
}

private data class TradeFingerprint(
  val eventAt: Instant,
  val priceBits: Long,
  val sizeBits: Long,
)

private fun RecordedTrade.isFailoverLatestRest(): Boolean = envelope.source.trim().lowercase() in FAILOVER_TRADE_SOURCES

private fun RecordedTrade.fingerprint(): TradeFingerprint {
  val price = if (envelope.payload.p == 0.0) 0.0 else envelope.payload.p
  val size = if (envelope.payload.s == 0.0) 0.0 else envelope.payload.s
  return TradeFingerprint(
    eventAt = envelope.payload.t,
    priceBits = price.toRawBits(),
    sizeBits = size.toRawBits(),
  )
}

private data class TradeSourceKey(
  val topic: String,
  val partition: Int,
  val offset: Long,
)

private fun RecordedTrade.sourceKey() = TradeSourceKey(topic, partition, offset)

internal fun tradeWindowEndMillis(timestamp: Instant): Long = Math.multiplyExact(Math.addExact(timestamp.epochSecond, 1L), 1_000L)

internal fun tradeWatermarkStrategy(
  maxOutOfOrderMs: Long,
  idleTimeoutMs: Long,
): WatermarkStrategy<RecordedTrade> =
  WatermarkStrategy
    .forGenerator<RecordedTrade>(PartitionedTradeWatermarkSupplier(maxOutOfOrderMs, idleTimeoutMs))
    .withTimestampAssigner(
      SerializableTimestampAssigner<RecordedTrade> { event, _ ->
        event.envelope.eventTs.toEpochMilli()
      },
    )

private class PartitionedTradeWatermarkSupplier(
  private val maxOutOfOrderMs: Long,
  private val idleTimeoutMs: Long,
) : WatermarkGeneratorSupplier<RecordedTrade> {
  override fun createWatermarkGenerator(context: WatermarkGeneratorSupplier.Context): WatermarkGenerator<RecordedTrade> {
    val clock = context.inputActivityClock
    return PartitionedTradeWatermarkGenerator(
      maxOutOfOrderMs = maxOutOfOrderMs,
      idleTimeoutMs = idleTimeoutMs,
      nowMillis = clock::relativeTimeMillis,
    )
  }
}

internal class PartitionedTradeWatermarkGenerator(
  private val maxOutOfOrderMs: Long,
  private val idleTimeoutMs: Long,
  private val nowMillis: () -> Long = { System.nanoTime() / 1_000_000L },
) : WatermarkGenerator<RecordedTrade> {
  init {
    require(maxOutOfOrderMs >= 0L) { "maxOutOfOrderMs must be non-negative" }
    require(idleTimeoutMs > 0L) { "idleTimeoutMs must be positive" }
  }

  private val partitions = LinkedHashMap<TradePartitionKey, PartitionWatermarkState>()
  private var lastEmittedWatermark = Long.MIN_VALUE
  private var startedAtMs: Long? = null
  private var markedIdle = false

  override fun onEvent(
    event: RecordedTrade,
    eventTimestamp: Long,
    output: WatermarkOutput,
  ) {
    val now = nowMillis()
    if (startedAtMs == null) {
      startedAtMs = now
    }
    if (tradeWindowEndMillis(event.envelope.payload.t) <= lastEmittedWatermark) {
      return
    }
    val key = TradePartitionKey(event.topic, event.partition)
    val existing = partitions[key]
    if (existing == null) {
      partitions[key] = PartitionWatermarkState(eventTimestamp, now, idle = false)
    } else {
      existing.maxTimestamp = maxOf(existing.maxTimestamp, eventTimestamp)
      existing.lastActivityMs = now
      existing.idle = false
    }
    if (markedIdle) {
      output.markActive()
      markedIdle = false
    }
  }

  override fun onPeriodicEmit(output: WatermarkOutput) {
    val now = nowMillis()
    val start = startedAtMs ?: now.also { startedAtMs = it }
    if (partitions.isEmpty()) {
      if (now - start >= idleTimeoutMs && !markedIdle) {
        markedIdle = true
        output.markIdle()
      }
      return
    }
    var minActiveWatermark = Long.MAX_VALUE
    var hasActive = false
    for (state in partitions.values) {
      if (!state.idle && now - state.lastActivityMs >= idleTimeoutMs) {
        state.idle = true
      }
      if (!state.idle) {
        hasActive = true
        val candidate = boundedOutOfOrderWatermark(state.maxTimestamp, maxOutOfOrderMs)
        if (candidate < minActiveWatermark) {
          minActiveWatermark = candidate
        }
      }
    }
    if (!hasActive) {
      if (!markedIdle) {
        markedIdle = true
        output.markIdle()
      }
      return
    }
    if (minActiveWatermark > lastEmittedWatermark) {
      lastEmittedWatermark = minActiveWatermark
      output.emitWatermark(Watermark(minActiveWatermark))
    }
  }
}

private data class TradePartitionKey(
  val topic: String,
  val partition: Int,
)

private class PartitionWatermarkState(
  var maxTimestamp: Long,
  var lastActivityMs: Long,
  var idle: Boolean,
)

private fun boundedOutOfOrderWatermark(
  maxTimestamp: Long,
  maxOutOfOrderMs: Long,
): Long =
  if (maxTimestamp <= Long.MIN_VALUE + maxOutOfOrderMs + 1L) {
    Long.MIN_VALUE
  } else {
    maxTimestamp - maxOutOfOrderMs - 1L
  }
