package ai.proompteng.dorvud.ta.flink

import ai.proompteng.dorvud.ta.stream.MicroBarPayload
import kotlinx.serialization.EncodeDefault
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import java.math.BigInteger
import java.time.DateTimeException
import java.time.Duration
import java.time.ZoneId
import kotlin.math.abs
import kotlin.math.floor

internal const val TECHNICAL_FEATURE_DEFINITION_V2 = "dorvud.technical-indicators-1m.v2"
internal const val TECHNICAL_FEATURE_DEFINITION = "dorvud.technical-indicators-1m.v3"
internal const val TECHNICAL_FEATURE_DEFINITION_V4 = "dorvud.technical-indicators-1m.v4"
internal const val TECHNICAL_FEATURE_SCHEMA = "dorvud.technical-feature.v1"
internal const val TECHNICAL_FEATURE_SCHEMA_VERSION_ENV = "TECHNICAL_FEATURE_SCHEMA_VERSION"
internal const val TECHNICAL_V4_MAX_ISOLATED_GAP_MINUTES = 1
internal const val TECHNICAL_V4_MAX_ISOLATED_GAPS_PER_SESSION = 30
private val technicalZone = ZoneId.of("America/New_York")
private val technicalInterval = Duration.ofMinutes(1)
internal val TECHNICAL_EMPTY_INPUTS_DIGEST: String = featureHash(JsonArray(emptyList()))

internal enum class TechnicalFeatureSchemaVersion : java.io.Serializable {
  V3,
  V4,
}

internal fun parseTechnicalFeatureSchemaVersion(raw: String?): TechnicalFeatureSchemaVersion {
  val normalized = raw?.trim()?.lowercase().orEmpty()
  return when (normalized) {
    "", "v3", TECHNICAL_FEATURE_DEFINITION -> TechnicalFeatureSchemaVersion.V3
    "v4", TECHNICAL_FEATURE_DEFINITION_V4 -> TechnicalFeatureSchemaVersion.V4
    else -> throw IllegalArgumentException("unsupported $TECHNICAL_FEATURE_SCHEMA_VERSION_ENV: $raw")
  }
}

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

@OptIn(ExperimentalSerializationApi::class)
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
  @EncodeDefault(EncodeDefault.Mode.NEVER)
  val inputsDigest: String? = null,
  @EncodeDefault(EncodeDefault.Mode.NEVER)
  val inputCount: Int? = null,
  @EncodeDefault(EncodeDefault.Mode.NEVER)
  val inputRevisionSum: String? = null,
  @EncodeDefault(EncodeDefault.Mode.NEVER)
  val suffixCount: Int? = null,
  @EncodeDefault(EncodeDefault.Mode.NEVER)
  val openAnchored: Boolean? = null,
  @EncodeDefault(EncodeDefault.Mode.NEVER)
  val maxGap: Int? = null,
  @EncodeDefault(EncodeDefault.Mode.NEVER)
  val vwapCarried: Boolean? = null,
  @EncodeDefault(EncodeDefault.Mode.NEVER)
  val barTraded: Boolean? = null,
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

internal val TECHNICAL_FEATURE_DEFINITION_HASH_V4: String =
  featureHash(
    JsonArray(
      listOf(
        TECHNICAL_FEATURE_DEFINITION_V4,
        FEATURE_SESSION_POLICY,
        "PT1M;IEX-clock-segments:08:00-09:30,09:30-16:00,16:00-17:00;canonical-session-recompute;no-synthetic-bars",
        "EMA:12,26;alpha:2/(n+1);seed:first-close;ready:12,26",
        "MACD:EMA12-EMA26;signal:9;seed:zero;ready:34",
        "RSI:14;gain-loss-alpha:1/14;seed:zero;ready:15;flat:0",
        "Bollinger:20;population-standard-deviation;2-sigma",
        "weighted-close:5m,session;source-VWAP:5m,session;zero-volume:unavailable",
        "volatility:60-log-returns;population-standard-deviation;not-annualized",
        "recursive:reset-after-gap;session:anchored-carry-forward-max-gap-$TECHNICAL_V4_MAX_ISOLATED_GAP_MINUTES-max-missing-$TECHNICAL_V4_MAX_ISOLATED_GAPS_PER_SESSION;rolling:contiguous-tail",
        "provenance:latest-input-plus-sha256-chain-digest-and-revision-sum",
        "binary64-times-1000000-round-half-positive-infinity;safe-signed-integer-string",
        "RSI:percentage-point-micros;volatility:ratio-ppm;prices:micros",
        "bar-winner:ingestion-nanos,partition,offset;raw-content:binary64-hex-v1",
        "cross-host-clock-skew-ms:$FEATURE_MAX_CLOCK_SKEW_MS",
      ).map(::JsonPrimitive),
    ),
  )

internal fun technicalFeatureDefinitionHashV2(): String = TECHNICAL_FEATURE_DEFINITION_HASH_V2

internal fun technicalFeatureDefinitionHash(): String = TECHNICAL_FEATURE_DEFINITION_HASH

internal fun technicalFeatureDefinitionHashV4(): String = TECHNICAL_FEATURE_DEFINITION_HASH_V4

internal fun technicalInputsDigest(inputs: List<MarketFeatureInput>): String =
  inputs.fold(TECHNICAL_EMPTY_INPUTS_DIGEST) { acc, input ->
    featureHash(
      JsonArray(
        listOf(
          JsonPrimitive(acc),
          marketFeatureJson.encodeToJsonElement(MarketFeatureInput.serializer(), input),
        ),
      ),
    )
  }

internal fun technicalInputRevisionSum(inputs: List<MarketFeatureInput>): String {
  var ingestionSum = BigInteger.ZERO
  var partitionSum = BigInteger.ZERO
  var offsetSum = BigInteger.ZERO
  for (input in inputs) {
    ingestionSum += input.ingestionTimeNanos.toBigInteger()
    partitionSum += input.sourcePartition.toBigInteger()
    offsetSum += input.sourceOffset.toBigInteger()
  }
  return "$ingestionSum:$partitionSum:$offsetSum"
}

internal fun technicalMicros(value: Double): String {
  require(value.isFinite()) { "technical value must be finite" }
  val scaled = value * 1_000_000
  val integral = floor(scaled)
  val rounded = if (scaled - integral >= 0.5) integral + 1 else integral
  require(abs(rounded) <= 9_007_199_254_740_991.0) { "technical value exceeds exact integer range" }
  return rounded.toLong().toString()
}

internal data class TechnicalSessionCoverage(
  val elapsedMinutes: Long,
  val inputCount: Int,
  val missingMinutes: Int,
  val contiguousSuffixStart: Int,
  val contiguousSuffixCount: Int,
  val openingAnchored: Boolean,
  val maxConsecutiveGapMinutes: Int,
) {
  val complete: Boolean
    get() = contiguousSuffixStart == 0 && openingAnchored

  val v4SessionContinuous: Boolean
    get() =
      openingAnchored &&
        maxConsecutiveGapMinutes <= TECHNICAL_V4_MAX_ISOLATED_GAP_MINUTES &&
        missingMinutes <= TECHNICAL_V4_MAX_ISOLATED_GAPS_PER_SESSION
}

private fun technicalSessionCoverage(
  bars: List<IntradayBarRecord>,
  sessionOpenMs: Long,
): TechnicalSessionCoverage {
  var suffixStart = bars.lastIndex
  while (suffixStart > 0 && bars[suffixStart - 1].eventTime.plus(technicalInterval) == bars[suffixStart].eventTime) {
    suffixStart -= 1
  }
  var maxConsecutiveGap = 0
  for (index in 1 until bars.size) {
    val gapMinutes = ((bars[index].eventTime.toEpochMilli() - bars[index - 1].eventTime.toEpochMilli()) / 60_000L - 1L).toInt()
    if (gapMinutes > maxConsecutiveGap) {
      maxConsecutiveGap = gapMinutes
    }
  }
  val elapsedMinutes = (bars.last().eventTime.toEpochMilli() + 60_000L - sessionOpenMs) / 60_000L
  return TechnicalSessionCoverage(
    elapsedMinutes = elapsedMinutes,
    inputCount = bars.size,
    missingMinutes = (elapsedMinutes - bars.size).toInt(),
    contiguousSuffixStart = suffixStart,
    contiguousSuffixCount = bars.size - suffixStart,
    openingAnchored = bars.first().eventTime.toEpochMilli() == sessionOpenMs,
    maxConsecutiveGapMinutes = maxConsecutiveGap,
  )
}

private fun technicalValues(
  bars: List<IntradayBarRecord>,
  coverage: TechnicalSessionCoverage,
  schemaVersion: TechnicalFeatureSchemaVersion,
): TechnicalMarketValues {
  val payloads = bars.map { MicroBarPayload(it.open, it.high, it.low, it.close, it.volume, it.vwap, it.tradeCount ?: 0, it.eventTime) }
  val contiguousSuffix = payloads.subList(coverage.contiguousSuffixStart, payloads.size)
  val state = contiguousSuffix.fold(IndicatorAccumulator()) { acc, bar -> advanceIndicators(acc, bar, technicalInterval, 61) }
  val sessionReady =
    when (schemaVersion) {
      TechnicalFeatureSchemaVersion.V3 -> coverage.complete
      TechnicalFeatureSchemaVersion.V4 -> coverage.v4SessionContinuous
    }

  fun value(
    status: TechnicalReadiness,
    number: Double?,
  ): TechnicalFeatureValue =
    TechnicalFeatureValue(status, if (status == TechnicalReadiness.READY) technicalMicros(requireNotNull(number)) else null)

  fun windowedStatus(count: Int): TechnicalReadiness =
    when {
      coverage.contiguousSuffixCount >= count -> TechnicalReadiness.READY
      coverage.elapsedMinutes < count -> TechnicalReadiness.WARMING
      else -> TechnicalReadiness.GAP
    }

  fun weighted(
    session: Boolean,
    sourceVwap: Boolean,
  ): TechnicalFeatureValue {
    val status =
      if (session) {
        if (sessionReady) TechnicalReadiness.READY else TechnicalReadiness.GAP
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
  schemaVersion: TechnicalFeatureSchemaVersion = TechnicalFeatureSchemaVersion.V3,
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
  val coverage = technicalSessionCoverage(bars, open)
  val values = technicalValues(bars, coverage, schemaVersion)
  if (inputMemo != null) {
    inputMemo.onSession(session)
    if (current !== previous) {
      inputMemo.evictAll(previous.bars, featureKey)
    }
    if (existing != null) {
      inputMemo.evict(existing, featureKey)
    }
  }
  val allInputs =
    bars.map { value ->
      if (value === bar) {
        computeMarketFeatureInput(bar).also { inputMemo?.put(bar, featureKey, session, it) }
      } else {
        inputMemo?.getOrCompute(value, featureKey, session) ?: computeMarketFeatureInput(value)
      }
    }
  val windowEndMs =
    bars
      .last()
      .eventTime
      .plusSeconds(60)
      .toEpochMilli()
  val material =
    when (schemaVersion) {
      TechnicalFeatureSchemaVersion.V3 ->
        TechnicalMarketFeatureMaterial(
          provider = bar.provider,
          feed = bar.feed,
          delayClass = bar.delayClass,
          universeId = bar.universeId,
          universeSymbolHash = bar.universeSymbolHash,
          symbol = bar.symbol,
          sessionDate = session,
          windowStartMs = open,
          windowEndMs = windowEndMs,
          inputs = allInputs,
          values = values,
        )
      TechnicalFeatureSchemaVersion.V4 -> {
        val currentMinuteTraded = bars.last().volume > 0.0
        val sessionVwapCarriedForward =
          values.vwapSessionPriceMicros.status == TechnicalReadiness.READY &&
            (coverage.missingMinutes > 0 || !currentMinuteTraded)
        TechnicalMarketFeatureMaterial(
          definitionId = TECHNICAL_FEATURE_DEFINITION_V4,
          definitionHash = TECHNICAL_FEATURE_DEFINITION_HASH_V4,
          provider = bar.provider,
          feed = bar.feed,
          delayClass = bar.delayClass,
          universeId = bar.universeId,
          universeSymbolHash = bar.universeSymbolHash,
          symbol = bar.symbol,
          sessionDate = session,
          windowStartMs = open,
          windowEndMs = windowEndMs,
          inputs = listOf(allInputs.last()),
          inputsDigest = technicalInputsDigest(allInputs),
          inputCount = allInputs.size,
          inputRevisionSum = technicalInputRevisionSum(allInputs),
          suffixCount = coverage.contiguousSuffixCount,
          openAnchored = coverage.openingAnchored,
          maxGap = coverage.maxConsecutiveGapMinutes,
          vwapCarried = sessionVwapCarriedForward,
          barTraded = currentMinuteTraded,
          values = values,
        )
      }
    }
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
  schemaVersion: TechnicalFeatureSchemaVersion = TechnicalFeatureSchemaVersion.V3,
): TechnicalFeatureTransition =
  try {
    advanceTechnicalFeature(previous, bar, computedAtMs, producerRevision, inputMemo, schemaVersion)
  } catch (cause: IllegalArgumentException) {
    TechnicalFeatureTransition(previous, null, cause.message ?: "invalid technical feature input")
  } catch (cause: DateTimeException) {
    TechnicalFeatureTransition(previous, null, cause.message ?: "invalid technical timestamp")
  } catch (cause: ArithmeticException) {
    TechnicalFeatureTransition(previous, null, cause.message ?: "technical timestamp overflow")
  }
