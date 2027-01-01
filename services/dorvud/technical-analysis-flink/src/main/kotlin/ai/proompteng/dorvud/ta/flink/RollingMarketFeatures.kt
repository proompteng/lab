package ai.proompteng.dorvud.ta.flink

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.math.BigInteger
import java.security.MessageDigest
import java.time.DateTimeException
import java.time.Instant
import java.time.LocalTime
import java.time.ZoneId
import java.util.HexFormat
import kotlin.math.floor

internal const val ROLLING_FEATURE_DEFINITION = "dorvud.observed-price-window.v2"
internal const val ROLLING_FEATURE_SCHEMA = "dorvud.market-feature.v1"
internal const val FEATURE_SESSION_POLICY = "alpaca.iex-clock-segments.new-york.v2"
internal const val FEATURE_LOOKBACK_MINUTES = 30
internal const val FEATURE_MAX_CLOCK_SKEW_MS = 5000L
internal const val ROLLING_INPUT_MEMO_MAX_ENTRIES = 8_192
internal const val TECHNICAL_INPUT_MEMO_MAX_ENTRIES = 32_768
private const val MINUTE_MS = 60_000L
private const val MAX_SAFE_INTEGER = 9_007_199_254_740_991L
private const val NANOS_PER_SECOND = 1_000_000_000L
private const val MIN_SAFE_NANOS_EPOCH_SECOND = -9_223_372_036L
private const val MAX_SAFE_NANOS_EPOCH_SECOND = 9_223_372_035L
private const val MAX_EXACT_LONG_VOLUME_BARS = 1_024
private val featureZone = ZoneId.of("America/New_York")
internal val marketFeatureJson: Json = Json { encodeDefaults = true }
private val featureHexFormat: HexFormat = HexFormat.of()
private val sha256Digest: ThreadLocal<MessageDigest> = ThreadLocal.withInitial { MessageDigest.getInstance("SHA-256") }
private val nanosPerSecondBig: BigInteger = BigInteger.valueOf(NANOS_PER_SECOND)

internal fun equityFeatureSegmentStart(eventTime: Instant): Long {
  val local = eventTime.atZone(featureZone)
  val time = local.toLocalTime()
  val start =
    when {
      time < LocalTime.of(9, 30) -> LocalTime.of(8, 0)
      time < LocalTime.of(16, 0) -> LocalTime.of(9, 30)
      else -> LocalTime.of(16, 0)
    }
  return local
    .toLocalDate()
    .atTime(start)
    .atZone(featureZone)
    .toInstant()
    .toEpochMilli()
}

internal fun executableIexSession(eventTime: Instant): String? {
  val time = eventTime.atZone(featureZone).toLocalTime()
  return when {
    time < LocalTime.of(8, 0) || time >= LocalTime.of(17, 0) -> null
    time < LocalTime.of(9, 30) -> "pre"
    time < LocalTime.of(16, 0) -> "regular"
    else -> "post"
  }
}

@Serializable
data class MarketFeatureInput(
  val eventTimeNanos: String,
  val ingestionTimeNanos: String,
  val sourceTopic: String,
  val sourcePartition: Int,
  val sourceOffset: String,
  val contentHash: String,
)

@Serializable
data class RollingMarketValues(
  val referencePriceMicros: String,
  val rangeHighPriceMicros: String,
  val rangeLowPriceMicros: String,
  val lastClosePriceMicros: String,
  val totalVolumeMicros: String,
)

@Serializable
data class RollingMarketFeatureMaterial(
  val schemaVersion: String = ROLLING_FEATURE_SCHEMA,
  val definitionId: String = ROLLING_FEATURE_DEFINITION,
  val definitionHash: String = ROLLING_FEATURE_DEFINITION_HASH,
  val provider: String,
  val feed: String,
  val delayClass: String,
  val universeId: String,
  val universeSymbolHash: String,
  val symbol: String,
  val sessionDate: String,
  val sessionPolicy: String = FEATURE_SESSION_POLICY,
  val windowStartMs: Long,
  val windowEndMs: Long,
  val inputs: List<MarketFeatureInput>,
  val values: RollingMarketValues,
)

@Serializable
data class RollingMarketFeature(
  val material: RollingMarketFeatureMaterial,
  val featureId: String,
  val computedAtMs: Long,
  val producerRevision: String,
)

data class RollingFeatureState(
  val sessionDate: String = "",
  val bars: List<IntradayBarRecord> = emptyList(),
  val lastFeatureId: String? = null,
) : java.io.Serializable

data class RollingFeatureTransition(
  val state: RollingFeatureState,
  val feature: RollingMarketFeature?,
  val rejection: String? = null,
)

internal data class FeatureInputCoordinate(
  val sourceTopic: String,
  val sourcePartition: Int,
  val sourceOffset: Long,
)

internal class MarketFeatureInputMemo(
  private val maxEntries: Int,
) {
  init {
    require(maxEntries > 0) { "maxEntries must be positive" }
  }

  private data class Entry(
    val featureKey: String,
    val input: MarketFeatureInput,
  )

  private var activeSessionDate: String = ""
  private val entries: LinkedHashMap<FeatureInputCoordinate, Entry> =
    object : LinkedHashMap<FeatureInputCoordinate, Entry>(minOf(maxEntries, 256), 0.75f, true) {
      override fun removeEldestEntry(eldest: MutableMap.MutableEntry<FeatureInputCoordinate, Entry>?): Boolean = size > maxEntries
    }

  internal var hits: Long = 0L
    private set

  internal var misses: Long = 0L
    private set

  internal val size: Int
    get() = entries.size

  fun onSession(sessionDate: String) {
    if (sessionDate > activeSessionDate) {
      entries.clear()
      activeSessionDate = sessionDate
    }
  }

  fun evict(
    bar: IntradayBarRecord,
    featureKey: String = rollingFeatureKey(bar),
  ) {
    val coord = FeatureInputCoordinate(bar.sourceTopic, bar.sourcePartition, bar.sourceOffset)
    if (entries[coord]?.featureKey == featureKey) {
      entries.remove(coord)
    }
  }

  fun evictAll(
    bars: Iterable<IntradayBarRecord>,
    featureKey: String,
  ) {
    for (bar in bars) {
      evict(bar, featureKey)
    }
  }

  fun lookup(
    bar: IntradayBarRecord,
    featureKey: String,
  ): MarketFeatureInput? {
    val coord = FeatureInputCoordinate(bar.sourceTopic, bar.sourcePartition, bar.sourceOffset)
    val cached = entries[coord]
    if (cached != null && cached.featureKey == featureKey) {
      hits += 1
      return cached.input
    }
    misses += 1
    return null
  }

  fun getOrCompute(
    bar: IntradayBarRecord,
    featureKey: String,
    sessionDate: String,
  ): MarketFeatureInput {
    val coord = FeatureInputCoordinate(bar.sourceTopic, bar.sourcePartition, bar.sourceOffset)
    val cached = entries[coord]
    if (cached != null && cached.featureKey == featureKey) {
      hits += 1
      return cached.input
    }
    misses += 1
    val computed = computeMarketFeatureInput(bar)
    if (sessionDate == activeSessionDate) {
      entries[coord] = Entry(featureKey, computed)
    }
    return computed
  }

  fun put(
    bar: IntradayBarRecord,
    featureKey: String,
    sessionDate: String,
    input: MarketFeatureInput,
  ) {
    if (sessionDate == activeSessionDate) {
      entries[FeatureInputCoordinate(bar.sourceTopic, bar.sourcePartition, bar.sourceOffset)] = Entry(featureKey, input)
    }
  }
}

private fun StringBuilder.appendJsonQuoted(value: String) {
  for (index in 0 until value.length) {
    val ch = value[index]
    if (ch < ' ' || ch == '"' || ch == '\\') {
      append(JsonPrimitive(value).toString())
      return
    }
  }
  append('"')
  append(value)
  append('"')
}

private fun StringBuilder.appendCanonicalJson(value: JsonElement) {
  when (value) {
    is JsonObject -> {
      append('{')
      val size = value.size
      if (size == 1) {
        val entry = value.entries.first()
        appendJsonQuoted(entry.key)
        append(':')
        appendCanonicalJson(entry.value)
      } else if (size > 1) {
        val keys = value.keys.toTypedArray()
        keys.sort()
        for (index in keys.indices) {
          if (index > 0) append(',')
          val key = keys[index]
          appendJsonQuoted(key)
          append(':')
          appendCanonicalJson(value.getValue(key))
        }
      }
      append('}')
    }
    is JsonArray -> {
      append('[')
      for (index in 0 until value.size) {
        if (index > 0) append(',')
        appendCanonicalJson(value[index])
      }
      append(']')
    }
    is JsonPrimitive -> {
      if (value.isString) {
        appendJsonQuoted(value.content)
      } else {
        append(value.content)
      }
    }
  }
}

private fun sha256Hex(canonical: String): String {
  val digest = sha256Digest.get()
  digest.reset()
  return featureHexFormat.formatHex(digest.digest(canonical.toByteArray(Charsets.UTF_8)))
}

internal fun featureHash(element: JsonElement): String {
  val builder = StringBuilder(256)
  builder.appendCanonicalJson(element)
  return sha256Hex(builder.toString())
}

internal val ROLLING_FEATURE_DEFINITION_HASH: String =
  featureHash(
    JsonArray(
      listOf(
        ROLLING_FEATURE_DEFINITION,
        FEATURE_SESSION_POLICY,
        "PT30M-maximum-context;observed-completed-minutes;gaps-unfilled",
        "binary64-times-1000000-round-half-positive-infinity",
        "bar-winner:ingestion-nanos,partition,offset",
        "raw-content:binary64-hex-v1",
        "cross-host-clock-skew-ms:$FEATURE_MAX_CLOCK_SKEW_MS",
      ).map(::JsonPrimitive),
    ),
  )

internal fun rollingFeatureDefinitionHash(): String = ROLLING_FEATURE_DEFINITION_HASH

internal fun featureNanos(value: Instant): String {
  val seconds = value.epochSecond
  val nano = value.nano
  return if (seconds in MIN_SAFE_NANOS_EPOCH_SECOND..MAX_SAFE_NANOS_EPOCH_SECOND) {
    (seconds * NANOS_PER_SECOND + nano).toString()
  } else {
    BigInteger
      .valueOf(seconds)
      .multiply(nanosPerSecondBig)
      .add(BigInteger.valueOf(nano.toLong()))
      .toString()
  }
}

private fun doubleBits(value: Double): String = featureHexFormat.toHexDigits(value.toRawBits())

internal fun featureBarContentHash(bar: IntradayBarRecord): String =
  featureBarContentHash(bar, featureNanos(bar.eventTime), featureNanos(bar.ingestionTime))

private fun featureBarContentHash(
  bar: IntradayBarRecord,
  eventTimeNanos: String,
  ingestionTimeNanos: String,
): String {
  val builder = StringBuilder(320)
  builder.append('[')
  builder.appendJsonQuoted(bar.provider)
  builder.append(',')
  builder.appendJsonQuoted(bar.universeId)
  builder.append(',')
  builder.appendJsonQuoted(bar.universeSymbolHash)
  builder.append(',')
  builder.appendJsonQuoted(bar.feed)
  builder.append(',')
  builder.appendJsonQuoted(bar.marketSession)
  builder.append(',')
  builder.appendJsonQuoted(bar.delayClass)
  builder.append(',')
  builder.appendJsonQuoted(bar.symbol)
  builder.append(',')
  builder.append('"').append(eventTimeNanos).append('"')
  builder.append(',')
  builder.append('"').append(ingestionTimeNanos).append('"')
  builder.append(',')
  builder.appendJsonQuoted(bar.channel)
  builder.append(',')
  builder.append(if (bar.final) "\"true\"" else "\"false\"")
  builder.append(',')
  builder.append('"').append(bar.schemaVersion).append('"')
  builder.append(',')
  builder.append('"').append(doubleBits(bar.open)).append('"')
  builder.append(',')
  builder.append('"').append(doubleBits(bar.high)).append('"')
  builder.append(',')
  builder.append('"').append(doubleBits(bar.low)).append('"')
  builder.append(',')
  builder.append('"').append(doubleBits(bar.close)).append('"')
  builder.append(',')
  builder.append('"').append(doubleBits(bar.volume)).append('"')
  builder.append(',')
  val vwap = bar.vwap
  if (vwap != null) {
    builder.append('"').append(doubleBits(vwap)).append('"')
  } else {
    builder.append("\"null\"")
  }
  builder.append(',')
  val tradeCount = bar.tradeCount
  if (tradeCount != null) {
    builder.append('"').append(tradeCount).append('"')
  } else {
    builder.append("\"null\"")
  }
  builder.append(']')
  return sha256Hex(builder.toString())
}

internal fun computeMarketFeatureInput(bar: IntradayBarRecord): MarketFeatureInput {
  val eventTimeNanos = featureNanos(bar.eventTime)
  val ingestionTimeNanos = featureNanos(bar.ingestionTime)
  return MarketFeatureInput(
    eventTimeNanos = eventTimeNanos,
    ingestionTimeNanos = ingestionTimeNanos,
    sourceTopic = bar.sourceTopic,
    sourcePartition = bar.sourcePartition,
    sourceOffset = bar.sourceOffset.toString(),
    contentHash = featureBarContentHash(bar, eventTimeNanos, ingestionTimeNanos),
  )
}

internal fun sameRollingFeatureIdentity(
  left: IntradayBarRecord,
  right: IntradayBarRecord,
): Boolean =
  left.provider == right.provider &&
    left.feed == right.feed &&
    left.delayClass == right.delayClass &&
    left.universeId == right.universeId &&
    left.universeSymbolHash == right.universeSymbolHash &&
    left.symbol == right.symbol

private fun rollingTotalVolumeMicros(bars: List<IntradayBarRecord>): String =
  if (bars.size <= MAX_EXACT_LONG_VOLUME_BARS) {
    var total = 0L
    for (bar in bars) {
      total = Math.addExact(total, featureMicros(bar.volume))
    }
    total.toString()
  } else {
    bars.fold(BigInteger.ZERO) { sum, value -> sum + featureMicros(value.volume).toBigInteger() }.toString()
  }

internal fun featureMicros(value: Double): Long {
  require(value.isFinite() && value >= 0) { "feature value must be finite and non-negative" }
  val scaled = value * 1_000_000
  val integral = floor(scaled)
  val rounded = if (scaled - integral >= 0.5) integral + 1 else integral
  require(rounded <= MAX_SAFE_INTEGER.toDouble()) { "feature value exceeds exact integer range" }
  return rounded.toLong()
}

internal fun compareFeatureBarRevision(
  left: IntradayBarRecord,
  right: IntradayBarRecord,
): Int =
  compareValues(left.ingestionTime, right.ingestionTime).takeIf { it != 0 }
    ?: compareValues(left.sourcePartition, right.sourcePartition).takeIf { it != 0 }
    ?: compareValues(left.sourceOffset, right.sourceOffset)

internal fun rollingFeatureKey(bar: IntradayBarRecord): String =
  "${bar.provider}|${bar.feed}|${bar.delayClass}|${bar.universeId}|${bar.universeSymbolHash}|${bar.symbol}"

internal fun validateMarketFeatureBar(
  bar: IntradayBarRecord,
  computedAtMs: Long,
) {
  require(bar.provider == "alpaca" && bar.feed == "iex" && bar.delayClass == "real_time_exchange_only") { "unsupported feature feed" }
  require(bar.marketSession == executableIexSession(bar.eventTime) && bar.final) { "features require finalized executable IEX bars" }
  require(bar.eventTime.nano == 0 && bar.eventTime.epochSecond % 60 == 0L) { "feature bar must be minute aligned" }
  require(bar.sourcePartition >= 0 && bar.sourceOffset >= 0) { "invalid feature source coordinates" }
  require(bar.ingestionTime.plusMillis(FEATURE_MAX_CLOCK_SKEW_MS) >= bar.eventTime.plusSeconds(60)) {
    "feature bar arrived before its window closed"
  }
  require(Math.addExact(computedAtMs, FEATURE_MAX_CLOCK_SKEW_MS) >= bar.eventTime.plusSeconds(60).toEpochMilli()) {
    "feature computation precedes the completed window"
  }
  require(
    bar.ingestionTime.toEpochMilli() <= Math.addExact(computedAtMs, FEATURE_MAX_CLOCK_SKEW_MS),
  ) { "feature computation precedes input availability" }
  require(
    listOf(bar.open, bar.high, bar.low, bar.close).all { it.isFinite() && it > 0 && featureMicros(it) > 0 },
  ) { "invalid feature price" }
  require(bar.low <= minOf(bar.open, bar.close) && bar.high >= maxOf(bar.open, bar.close) && bar.high >= bar.low) {
    "inconsistent feature range"
  }
  featureMicros(bar.volume)
}

internal fun advanceRollingFeature(
  previous: RollingFeatureState,
  bar: IntradayBarRecord,
  computedAtMs: Long,
  producerRevision: String,
  inputMemo: MarketFeatureInputMemo? = null,
): RollingFeatureTransition {
  validateMarketFeatureBar(bar, computedAtMs)
  val sessionDate =
    bar.eventTime
      .atZone(featureZone)
      .toLocalDate()
      .toString()
  if (sessionDate < previous.sessionDate) return RollingFeatureTransition(previous, null)
  val segment = equityFeatureSegmentStart(bar.eventTime)
  val previousSegment = previous.bars.lastOrNull()?.let { equityFeatureSegmentStart(it.eventTime) }
  if (sessionDate == previous.sessionDate && previousSegment != null && segment < previousSegment) {
    return RollingFeatureTransition(previous, null)
  }
  val current = if (sessionDate == previous.sessionDate && segment == previousSegment) previous else RollingFeatureState(sessionDate)
  require(current.bars.all { sameRollingFeatureIdentity(it, bar) }) { "mixed feature identity" }
  val featureKey = rollingFeatureKey(bar)
  val duplicate =
    current.bars.find {
      it.sourceTopic == bar.sourceTopic && it.sourcePartition == bar.sourcePartition &&
        it.sourceOffset == bar.sourceOffset
    }
  if (duplicate != null) {
    val duplicateHash = inputMemo?.lookup(duplicate, featureKey)?.contentHash ?: featureBarContentHash(duplicate)
    require(duplicateHash == featureBarContentHash(bar)) { "conflicting immutable feature input" }
    return RollingFeatureTransition(current, null)
  }
  val existing = current.bars.find { it.eventTime == bar.eventTime }
  if (existing != null && compareFeatureBarRevision(bar, existing) <= 0) return RollingFeatureTransition(current, null)
  val canonical = (current.bars.filter { it.eventTime != bar.eventTime } + bar).sortedBy { it.eventTime }
  val end =
    canonical
      .last()
      .eventTime
      .plusSeconds(60)
      .toEpochMilli()
  val open = equityFeatureSegmentStart(canonical.last().eventTime)
  val start = maxOf(open, end - FEATURE_LOOKBACK_MINUTES * MINUTE_MS)
  val bars = canonical.filter { it.eventTime.toEpochMilli() >= start }
  val values =
    RollingMarketValues(
      featureMicros(bars.first().open).toString(),
      featureMicros(bars.maxOf { it.high }).toString(),
      featureMicros(bars.minOf { it.low }).toString(),
      featureMicros(bars.last().close).toString(),
      rollingTotalVolumeMicros(bars),
    )
  if (inputMemo != null) {
    inputMemo.onSession(sessionDate)
    if (current !== previous) {
      inputMemo.evictAll(previous.bars, featureKey)
    }
    if (existing != null) {
      inputMemo.evict(existing, featureKey)
    }
    for (old in current.bars) {
      if (old.eventTime.toEpochMilli() < start) {
        inputMemo.evict(old, featureKey)
      }
    }
  }
  val inputs =
    bars.map { value ->
      if (value === bar) {
        computeMarketFeatureInput(bar).also { inputMemo?.put(bar, featureKey, sessionDate, it) }
      } else {
        inputMemo?.getOrCompute(value, featureKey, sessionDate) ?: computeMarketFeatureInput(value)
      }
    }
  val state = RollingFeatureState(sessionDate, bars, current.lastFeatureId)
  val material =
    RollingMarketFeatureMaterial(
      provider = bar.provider,
      feed = bar.feed,
      delayClass = bar.delayClass,
      universeId = bar.universeId,
      universeSymbolHash = bar.universeSymbolHash,
      symbol = bar.symbol,
      sessionDate = sessionDate,
      windowStartMs = start,
      windowEndMs = end,
      inputs = inputs,
      values = values,
    )
  val id = featureHash(marketFeatureJson.encodeToJsonElement(RollingMarketFeatureMaterial.serializer(), material))
  if (id == current.lastFeatureId) return RollingFeatureTransition(state, null)
  return RollingFeatureTransition(state.copy(lastFeatureId = id), RollingMarketFeature(material, id, computedAtMs, producerRevision))
}

internal fun processRollingFeature(
  previous: RollingFeatureState,
  bar: IntradayBarRecord,
  computedAtMs: Long,
  producerRevision: String,
  inputMemo: MarketFeatureInputMemo? = null,
): RollingFeatureTransition =
  try {
    advanceRollingFeature(previous, bar, computedAtMs, producerRevision, inputMemo)
  } catch (error: IllegalArgumentException) {
    RollingFeatureTransition(previous, null, error.message ?: "invalid feature input")
  } catch (error: DateTimeException) {
    RollingFeatureTransition(previous, null, error.message ?: "invalid feature timestamp")
  } catch (error: ArithmeticException) {
    RollingFeatureTransition(previous, null, error.message ?: "feature timestamp overflow")
  }
