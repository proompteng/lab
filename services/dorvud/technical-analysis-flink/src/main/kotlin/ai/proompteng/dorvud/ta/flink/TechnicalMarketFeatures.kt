package ai.proompteng.dorvud.ta.flink

import ai.proompteng.dorvud.ta.stream.MicroBarPayload
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import java.time.DateTimeException
import java.time.Duration
import java.time.ZoneId
import kotlin.math.abs
import kotlin.math.floor

internal const val TECHNICAL_FEATURE_DEFINITION_V2 = "dorvud.technical-indicators-1m.v2"
internal const val TECHNICAL_FEATURE_DEFINITION = "dorvud.technical-indicators-1m.v3"
internal const val TECHNICAL_FEATURE_SCHEMA = "dorvud.technical-feature.v1"
private val technicalZone = ZoneId.of("America/New_York")
private val technicalInterval = Duration.ofMinutes(1)

@Serializable
enum class TechnicalReadiness { READY, WARMING, GAP, SOURCE_MISSING, ZERO_VOLUME }

@Serializable
data class TechnicalFeatureValue(
  val status: TechnicalReadiness,
  val value: String? = null,
)

@Serializable
data class TechnicalMarketValues(
  val ema12PriceMicros: TechnicalFeatureValue,
  val ema26PriceMicros: TechnicalFeatureValue,
  val macdPriceMicros: TechnicalFeatureValue,
  val macdSignalPriceMicros: TechnicalFeatureValue,
  val macdHistogramPriceMicros: TechnicalFeatureValue,
  val rsi14Micros: TechnicalFeatureValue,
  val bollingerMiddlePriceMicros: TechnicalFeatureValue,
  val bollingerUpperPriceMicros: TechnicalFeatureValue,
  val bollingerLowerPriceMicros: TechnicalFeatureValue,
  val weightedClose5mPriceMicros: TechnicalFeatureValue,
  val weightedCloseSessionPriceMicros: TechnicalFeatureValue,
  val vwap5mPriceMicros: TechnicalFeatureValue,
  val vwapSessionPriceMicros: TechnicalFeatureValue,
  val realizedVolatility60ReturnsPpm: TechnicalFeatureValue,
)

@Serializable
data class TechnicalMarketFeatureMaterial(
  val schemaVersion: String = TECHNICAL_FEATURE_SCHEMA,
  val definitionId: String = TECHNICAL_FEATURE_DEFINITION,
  val definitionHash: String = TECHNICAL_FEATURE_DEFINITION_HASH,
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
  val values: TechnicalMarketValues,
)

@Serializable
data class TechnicalMarketFeature(
  val material: TechnicalMarketFeatureMaterial,
  val featureId: String,
  val computedAtMs: Long,
  val producerRevision: String,
)

data class TechnicalFeatureState(
  val sessionDate: String = "",
  val bars: List<IntradayBarRecord> = emptyList(),
  val lastFeatureId: String? = null,
) : java.io.Serializable

data class TechnicalFeatureTransition(
  val state: TechnicalFeatureState,
  val feature: TechnicalMarketFeature?,
  val rejection: String? = null,
)

internal val TECHNICAL_FEATURE_DEFINITION_HASH_V2: String =
  featureHash(
    JsonArray(
      listOf(
        TECHNICAL_FEATURE_DEFINITION_V2,
        FEATURE_SESSION_POLICY,
        "PT1M;IEX-clock-segments:08:00-09:30,09:30-16:00,16:00-17:00;canonical-session-recompute;no-synthetic-bars",
        "EMA:12,26;alpha:2/(n+1);seed:first-close;ready:12,26",
        "MACD:EMA12-EMA26;signal:9;seed:zero;ready:34",
        "RSI:14;gain-loss-alpha:1/14;seed:zero;ready:15;flat:0",
        "Bollinger:20;population-standard-deviation;2-sigma",
        "weighted-close:5m,session;source-VWAP:5m,session;zero-volume:unavailable",
        "volatility:60-log-returns;population-standard-deviation;not-annualized",
        "recursive-and-session:complete-from-open;rolling:contiguous-tail",
        "binary64-times-1000000-round-half-positive-infinity;safe-signed-integer-string",
        "RSI:percentage-point-micros;volatility:ratio-ppm;prices:micros",
        "bar-winner:ingestion-nanos,partition,offset;raw-content:binary64-hex-v1",
        "cross-host-clock-skew-ms:$FEATURE_MAX_CLOCK_SKEW_MS",
      ).map(::JsonPrimitive),
    ),
  )

internal val TECHNICAL_FEATURE_DEFINITION_HASH: String =
  featureHash(
    JsonArray(
      listOf(
        TECHNICAL_FEATURE_DEFINITION,
        FEATURE_SESSION_POLICY,
        "PT1M;IEX-clock-segments:08:00-09:30,09:30-16:00,16:00-17:00;canonical-session-recompute;no-synthetic-bars",
        "EMA:12,26;alpha:2/(n+1);seed:first-close;ready:12,26",
        "MACD:EMA12-EMA26;signal:9;seed:zero;ready:34",
        "RSI:14;gain-loss-alpha:1/14;seed:zero;ready:15;flat:0",
        "Bollinger:20;population-standard-deviation;2-sigma",
        "weighted-close:5m,session;source-VWAP:5m,session;zero-volume:unavailable",
        "volatility:60-log-returns;population-standard-deviation;not-annualized",
        "recursive:reset-after-gap;session:complete-from-open;rolling:contiguous-tail",
        "binary64-times-1000000-round-half-positive-infinity;safe-signed-integer-string",
        "RSI:percentage-point-micros;volatility:ratio-ppm;prices:micros",
        "bar-winner:ingestion-nanos,partition,offset;raw-content:binary64-hex-v1",
        "cross-host-clock-skew-ms:$FEATURE_MAX_CLOCK_SKEW_MS",
      ).map(::JsonPrimitive),
    ),
  )

internal fun technicalFeatureDefinitionHashV2(): String = TECHNICAL_FEATURE_DEFINITION_HASH_V2

internal fun technicalFeatureDefinitionHash(): String = TECHNICAL_FEATURE_DEFINITION_HASH

internal fun technicalMicros(value: Double): String {
  require(value.isFinite()) { "technical value must be finite" }
  val scaled = value * 1_000_000
  val integral = floor(scaled)
  val rounded = if (scaled - integral >= 0.5) integral + 1 else integral
  require(abs(rounded) <= 9_007_199_254_740_991.0) { "technical value exceeds exact integer range" }
  return rounded.toLong().toString()
}

private fun technicalValues(
  bars: List<IntradayBarRecord>,
  sessionOpenMs: Long,
): TechnicalMarketValues {
  val payloads = bars.map { MicroBarPayload(it.open, it.high, it.low, it.close, it.volume, it.vwap, it.tradeCount ?: 0, it.eventTime) }
  var suffixStart = payloads.lastIndex
  while (suffixStart > 0 && payloads[suffixStart - 1].t.plus(technicalInterval) == payloads[suffixStart].t) {
    suffixStart -= 1
  }
  val contiguousSuffix = payloads.subList(suffixStart, payloads.size)
  val state = contiguousSuffix.fold(IndicatorAccumulator()) { acc, bar -> advanceIndicators(acc, bar, technicalInterval, 61) }
  val complete = suffixStart == 0 && payloads.first().t.toEpochMilli() == sessionOpenMs
  val elapsedMinutes = (bars.last().eventTime.toEpochMilli() + 60_000L - sessionOpenMs) / 60_000L

  fun value(
    status: TechnicalReadiness,
    number: Double?,
  ): TechnicalFeatureValue =
    TechnicalFeatureValue(status, if (status == TechnicalReadiness.READY) technicalMicros(requireNotNull(number)) else null)

  fun windowedStatus(count: Int): TechnicalReadiness =
    when {
      contiguousSuffix.size >= count -> TechnicalReadiness.READY
      elapsedMinutes < count -> TechnicalReadiness.WARMING
      else -> TechnicalReadiness.GAP
    }

  fun weighted(
    session: Boolean,
    sourceVwap: Boolean,
  ): TechnicalFeatureValue {
    val status =
      if (session) {
        if (complete) TechnicalReadiness.READY else TechnicalReadiness.GAP
      } else {
        windowedStatus(5)
      }
    if (status != TechnicalReadiness.READY) return value(status, null)
    val selected = if (session) payloads else contiguousSuffix.takeLast(5)
    if (selected.sumOf { it.v } == 0.0) return value(TechnicalReadiness.ZERO_VOLUME, null)
    if (sourceVwap && selected.any { it.v > 0 && it.vwap == null }) return value(TechnicalReadiness.SOURCE_MISSING, null)
    return value(TechnicalReadiness.READY, indicatorWeightedPrice(selected, sourceVwap))
  }
  val macd = state.ema12 - state.ema26
  val bands = indicatorBollinger(state, technicalInterval)
  val bandsStatus = windowedStatus(20)
  return TechnicalMarketValues(
    value(windowedStatus(12), state.ema12),
    value(windowedStatus(26), state.ema26),
    value(windowedStatus(34), macd),
    value(windowedStatus(34), state.macdSignal),
    value(windowedStatus(34), macd - state.macdSignal),
    value(windowedStatus(15), indicatorRsi(state)),
    value(bandsStatus, bands?.mid),
    value(bandsStatus, bands?.upper),
    value(bandsStatus, bands?.lower),
    weighted(false, false),
    weighted(true, false),
    weighted(false, true),
    weighted(true, true),
    value(windowedStatus(61), indicatorVolatility(state, 60, technicalInterval)),
  )
}

internal fun advanceTechnicalFeature(
  previous: TechnicalFeatureState,
  bar: IntradayBarRecord,
  computedAtMs: Long,
  producerRevision: String,
  inputMemo: MarketFeatureInputMemo? = null,
): TechnicalFeatureTransition {
  validateMarketFeatureBar(bar, computedAtMs)
  val local = bar.eventTime.atZone(technicalZone)
  val session = local.toLocalDate().toString()
  if (session < previous.sessionDate) return TechnicalFeatureTransition(previous, null)
  val segment = equityFeatureSegmentStart(bar.eventTime)
  val previousSegment = previous.bars.lastOrNull()?.let { equityFeatureSegmentStart(it.eventTime) }
  if (session == previous.sessionDate && previousSegment != null && segment < previousSegment) {
    return TechnicalFeatureTransition(previous, null)
  }
  val current = if (session == previous.sessionDate && segment == previousSegment) previous else TechnicalFeatureState(session)
  require(current.bars.all { sameRollingFeatureIdentity(it, bar) && it.sourceTopic == bar.sourceTopic }) {
    "mixed technical feature identity"
  }
  val featureKey = rollingFeatureKey(bar)
  val duplicate =
    current.bars.find {
      it.sourceTopic == bar.sourceTopic && it.sourcePartition == bar.sourcePartition && it.sourceOffset == bar.sourceOffset
    }
  if (duplicate != null) {
    val duplicateHash = inputMemo?.lookup(duplicate, featureKey)?.contentHash ?: featureBarContentHash(duplicate)
    require(duplicateHash == featureBarContentHash(bar)) { "conflicting immutable technical input" }
    return TechnicalFeatureTransition(current, null)
  }
  val existing = current.bars.find { it.eventTime == bar.eventTime }
  if (existing != null && compareFeatureBarRevision(bar, existing) <= 0) return TechnicalFeatureTransition(current, null)
  val bars = (current.bars.filter { it.eventTime != bar.eventTime } + bar).sortedBy { it.eventTime }
  require(bars.all { it.ingestionTime.toEpochMilli() <= Math.addExact(computedAtMs, FEATURE_MAX_CLOCK_SKEW_MS) }) {
    "technical computation precedes retained input availability"
  }
  require(bars.size <= 390) { "technical session exceeds bounded history" }
  val open = equityFeatureSegmentStart(bars.last().eventTime)
  val values = technicalValues(bars, open)
  if (inputMemo != null) {
    inputMemo.onSession(session)
    if (current !== previous) {
      inputMemo.evictAll(previous.bars, featureKey)
    }
    if (existing != null) {
      inputMemo.evict(existing, featureKey)
    }
  }
  val inputs =
    bars.map { value ->
      if (value === bar) {
        computeMarketFeatureInput(bar).also { inputMemo?.put(bar, featureKey, session, it) }
      } else {
        inputMemo?.getOrCompute(value, featureKey, session) ?: computeMarketFeatureInput(value)
      }
    }
  val material =
    TechnicalMarketFeatureMaterial(
      provider = bar.provider,
      feed = bar.feed,
      delayClass = bar.delayClass,
      universeId = bar.universeId,
      universeSymbolHash = bar.universeSymbolHash,
      symbol = bar.symbol,
      sessionDate = session,
      windowStartMs = open,
      windowEndMs =
        bars
          .last()
          .eventTime
          .plusSeconds(60)
          .toEpochMilli(),
      inputs = inputs,
      values = values,
    )
  val id = featureHash(marketFeatureJson.encodeToJsonElement(TechnicalMarketFeatureMaterial.serializer(), material))
  val state = TechnicalFeatureState(session, bars, id)
  return TechnicalFeatureTransition(
    state,
    if (id == current.lastFeatureId) {
      null
    } else {
      TechnicalMarketFeature(material, id, computedAtMs, producerRevision)
    },
  )
}

internal fun processTechnicalFeature(
  previous: TechnicalFeatureState,
  bar: IntradayBarRecord,
  computedAtMs: Long,
  producerRevision: String,
  inputMemo: MarketFeatureInputMemo? = null,
): TechnicalFeatureTransition =
  try {
    advanceTechnicalFeature(previous, bar, computedAtMs, producerRevision, inputMemo)
  } catch (cause: IllegalArgumentException) {
    TechnicalFeatureTransition(previous, null, cause.message ?: "invalid technical feature input")
  } catch (cause: DateTimeException) {
    TechnicalFeatureTransition(previous, null, cause.message ?: "invalid technical timestamp")
  } catch (cause: ArithmeticException) {
    TechnicalFeatureTransition(previous, null, cause.message ?: "technical timestamp overflow")
  }
