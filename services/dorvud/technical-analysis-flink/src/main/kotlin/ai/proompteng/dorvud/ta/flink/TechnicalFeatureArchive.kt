package ai.proompteng.dorvud.ta.flink

import kotlinx.serialization.json.JsonObject
import java.time.Instant
import java.time.ZoneId

private val v4TechnicalMaterialFields =
  listOf(
    "inputsDigest",
    "inputCount",
    "inputRevisionSum",
    "suffixCount",
    "openAnchored",
    "maxGap",
    "vwapCarried",
    "barTraded",
  )

private val revisionSumPattern = Regex("(?:0|[1-9][0-9]*):(?:0|[1-9][0-9]*):(?:0|[1-9][0-9]*)")

internal fun decodeArchivedTechnicalFeature(
  record: ArchiveKafkaRecord,
  routes: Map<String, ArchiveRoute>,
  archivedAtMs: Long,
): ArchivedMarketFeature {
  val json = marketFeatureJson
  val document = json.parseToJsonElement(record.value)
  require(document is JsonObject) { "technical feature must be an object" }
  val supplied = document["material"]
  require(supplied is JsonObject && listOf("schemaVersion", "definitionId", "definitionHash", "sessionPolicy").all { it in supplied }) {
    "technical contract fields must be explicit"
  }
  val feature = json.decodeFromJsonElement(TechnicalMarketFeature.serializer(), document)
  val material = feature.material
  val isV2 =
    material.definitionId == TECHNICAL_FEATURE_DEFINITION_V2 &&
      material.definitionHash == technicalFeatureDefinitionHashV2()
  val isV3 =
    material.definitionId == TECHNICAL_FEATURE_DEFINITION &&
      material.definitionHash == technicalFeatureDefinitionHash()
  val isV4 =
    material.definitionId == TECHNICAL_FEATURE_DEFINITION_V4 &&
      material.definitionHash == technicalFeatureDefinitionHashV4()
  require(material.schemaVersion == TECHNICAL_FEATURE_SCHEMA && (isV2 || isV3 || isV4)) { "unknown technical contract" }
  if (isV4) {
    require(v4TechnicalMaterialFields.all { it in supplied }) { "missing required v4 technical contract fields" }
  } else {
    require(v4TechnicalMaterialFields.none { it in supplied }) { "unexpected v4 fields in legacy technical contract" }
  }
  require(feature.featureId == featureHash(json.encodeToJsonElement(TechnicalMarketFeatureMaterial.serializer(), material))) {
    "technical content hash mismatch"
  }
  require(
    material.provider == "alpaca" && material.feed == "iex" && material.delayClass == "real_time_exchange_only" &&
      material.sessionPolicy == FEATURE_SESSION_POLICY && feature.producerRevision.isNotBlank(),
  ) { "unsupported technical identity" }
  require(record.partition >= 0 && record.offset >= 0) { "invalid technical transport" }
  require(
    material.windowStartMs in 0..253_402_300_799_999L && material.windowStartMs % 60_000 == 0L &&
      material.windowEndMs > material.windowStartMs && material.windowEndMs <= material.windowStartMs + 390 * 60_000 &&
      material.windowEndMs % 60_000 == 0L &&
      if (isV4) material.inputs.size == 1 else material.inputs.size in 1..390,
  ) { "invalid technical window" }
  val start = Instant.ofEpochMilli(material.windowStartMs).atZone(ZoneId.of("America/New_York"))
  require(
    material.windowStartMs == equityFeatureSegmentStart(Instant.ofEpochMilli(material.windowEndMs - 1)) &&
      start.toLocalDate().toString() == material.sessionDate,
  ) {
    "technical session mismatch"
  }
  require(
    feature.computedAtMs in (material.windowEndMs - FEATURE_MAX_CLOCK_SKEW_MS)..253_402_300_799_999L &&
      feature.computedAtMs <= archivedAtMs + FEATURE_MAX_CLOCK_SKEW_MS,
  ) { "invalid technical availability" }
  var previous = (material.windowStartMs - 60_000).toBigInteger() * 1_000_000L.toBigInteger()
  val latestIngestion =
    (feature.computedAtMs + FEATURE_MAX_CLOCK_SKEW_MS).toBigInteger() * 1_000_000L.toBigInteger() + 999_999L.toBigInteger()
  val coordinates = mutableSetOf<String>()
  val topics = mutableSetOf<String>()
  for (input in material.inputs) {
    require(
      listOf(input.eventTimeNanos, input.ingestionTimeNanos, input.sourceOffset).all {
        it.matches(Regex("0|[1-9][0-9]*"))
      },
    ) { "invalid technical input integer" }
    val time = input.eventTimeNanos.toBigInteger()
    val ingestion = input.ingestionTimeNanos.toBigInteger()
    require(
      time > previous && time >= material.windowStartMs.toBigInteger() * 1_000_000L.toBigInteger() &&
        time < material.windowEndMs.toBigInteger() * 1_000_000L.toBigInteger() &&
        time % 60_000_000_000L.toBigInteger() == java.math.BigInteger.ZERO,
    ) {
      "technical inputs must be canonical session minutes"
    }
    require(
      ingestion + FEATURE_MAX_CLOCK_SKEW_MS.toBigInteger() * 1_000_000L.toBigInteger() >= time + 60_000_000_000L.toBigInteger() &&
        ingestion <= latestIngestion,
    ) {
      "technical computation precedes input"
    }
    require(
      input.sourcePartition >= 0 && input.sourceOffset.toLongOrNull()?.let { it >= 0 } == true &&
        input.contentHash.matches(Regex("[0-9a-f]{64}")) &&
        coordinates.add("${input.sourceTopic}:${input.sourcePartition}:${input.sourceOffset}"),
    ) {
      "invalid technical provenance"
    }
    val route = requireNotNull(routes[input.sourceTopic]) { "unknown technical input topic" }
    require(
      route.kind == ArchiveRecordKind.Bar && route.feed == material.feed && route.universe.id == material.universeId &&
        route.universe.symbolHash == material.universeSymbolHash && material.symbol in route.universe.symbols,
    ) { "technical universe mismatch" }
    topics.add(input.sourceTopic)
    previous = time
  }
  require(topics.size == 1 && previous == (material.windowEndMs - 60_000).toBigInteger() * 1_000_000L.toBigInteger()) {
    "technical input window is incomplete or mixed"
  }
  val elapsedMinutes = (material.windowEndMs - material.windowStartMs) / 60_000L
  val times =
    material.inputs.map {
      it.eventTimeNanos
        .toBigInteger()
        .divide(1_000_000L.toBigInteger())
        .toLong()
    }
  val contiguousSuffixLength: Int
  val complete: Boolean
  val v4SessionContinuous: Boolean
  val v4MissingMinutes: Int
  val v4CurrentMinuteTraded: Boolean
  val v4SessionVwapCarriedForward: Boolean
  if (isV4) {
    val inputsDigest = requireNotNull(material.inputsDigest) { "missing v4 inputsDigest" }
    val inputCount = requireNotNull(material.inputCount) { "missing v4 inputCount" }
    val inputRevisionSum = requireNotNull(material.inputRevisionSum) { "missing v4 inputRevisionSum" }
    val suffixCount = requireNotNull(material.suffixCount) { "missing v4 suffixCount" }
    val openingAnchored = requireNotNull(material.openAnchored) { "missing v4 openAnchored" }
    val maxGap = requireNotNull(material.maxGap) { "missing v4 maxGap" }
    val carriedForward = requireNotNull(material.vwapCarried) { "missing v4 vwapCarried" }
    val currentTraded = requireNotNull(material.barTraded) { "missing v4 barTraded" }
    require(inputsDigest.matches(Regex("[0-9a-f]{64}"))) { "invalid v4 inputsDigest" }
    require(revisionSumPattern.matches(inputRevisionSum)) { "invalid v4 inputRevisionSum" }
    require(inputCount in 1..elapsedMinutes.toInt() && suffixCount in 1..inputCount && maxGap >= 0) {
      "invalid v4 coverage counts"
    }
    val revParts = inputRevisionSum.split(':')
    val sumIng = revParts[0].toBigInteger()
    val sumPart = revParts[1].toBigInteger()
    val sumOff = revParts[2].toBigInteger()
    val latestInput = material.inputs.single()
    val latestIng = latestInput.ingestionTimeNanos.toBigInteger()
    val latestPart = latestInput.sourcePartition.toBigInteger()
    val latestOff = latestInput.sourceOffset.toBigInteger()
    val priorCount = (inputCount - 1).toBigInteger()
    val minPriorIng = (material.windowStartMs + 60_000L - FEATURE_MAX_CLOCK_SKEW_MS).toBigInteger() * 1_000_000L.toBigInteger()
    require(
      sumIng >= latestIng + priorCount * minPriorIng &&
        sumIng <= latestIng + priorCount * latestIngestion &&
        sumPart >= latestPart &&
        sumPart <= latestPart + priorCount * Int.MAX_VALUE.toBigInteger() &&
        sumOff >= latestOff &&
        sumOff <= latestOff + priorCount * Long.MAX_VALUE.toBigInteger(),
    ) { "invalid v4 inputRevisionSum bounds" }
    val missingMinutes = elapsedMinutes.toInt() - inputCount
    if (missingMinutes == 0) {
      require(openingAnchored && suffixCount == inputCount && maxGap == 0) {
        "inconsistent v4 complete session coverage"
      }
    } else if (openingAnchored) {
      require(inputCount >= 2 && maxGap in 1..missingMinutes && suffixCount <= inputCount - 1) {
        "inconsistent v4 anchored gapped coverage"
      }
    } else {
      require(maxGap in 0..(missingMinutes - 1)) { "inconsistent v4 unanchored gap coverage" }
      require((maxGap == 0 && suffixCount == inputCount) || (maxGap >= 1 && suffixCount <= inputCount - 1)) {
        "inconsistent v4 unanchored suffix coverage"
      }
    }
    if (inputCount == 1) {
      require(inputsDigest == technicalInputsDigest(material.inputs)) { "v4 single-input digest mismatch" }
      require(inputRevisionSum == technicalInputRevisionSum(material.inputs)) { "v4 single-input revision sum mismatch" }
    }
    contiguousSuffixLength = suffixCount
    complete = missingMinutes == 0 && openingAnchored
    v4SessionContinuous =
      openingAnchored &&
      maxGap <= TECHNICAL_V4_MAX_ISOLATED_GAP_MINUTES &&
      missingMinutes <= TECHNICAL_V4_MAX_ISOLATED_GAPS_PER_SESSION
    v4MissingMinutes = missingMinutes
    v4CurrentMinuteTraded = currentTraded
    v4SessionVwapCarriedForward = carriedForward
  } else {
    var suffixStart = times.lastIndex
    while (suffixStart > 0 && times[suffixStart] - times[suffixStart - 1] == 60_000L) {
      suffixStart -= 1
    }
    contiguousSuffixLength = times.size - suffixStart
    complete = suffixStart == 0 && times.first() == material.windowStartMs
    v4SessionContinuous = false
    v4MissingMinutes = 0
    v4CurrentMinuteTraded = false
    v4SessionVwapCarriedForward = false
  }
  val sessionFields = setOf("weightedCloseSessionPriceMicros", "vwapSessionPriceMicros")
  val recursiveHorizons =
    mapOf(
      "ema12PriceMicros" to 12,
      "ema26PriceMicros" to 26,
      "macdPriceMicros" to 34,
      "macdSignalPriceMicros" to 34,
      "macdHistogramPriceMicros" to 34,
      "rsi14Micros" to 15,
      "weightedCloseSessionPriceMicros" to 1,
      "vwapSessionPriceMicros" to 1,
    )
  val rollingHorizons =
    mapOf(
      "bollingerMiddlePriceMicros" to 20,
      "bollingerUpperPriceMicros" to 20,
      "bollingerLowerPriceMicros" to 20,
      "weightedClose5mPriceMicros" to 5,
      "vwap5mPriceMicros" to 5,
      "realizedVolatility60ReturnsPpm" to 61,
    )
  val values = json.encodeToJsonElement(TechnicalMarketValues.serializer(), material.values) as JsonObject
  for ((name, encoded) in values) {
    val value = json.decodeFromJsonElement(TechnicalFeatureValue.serializer(), encoded)
    require((value.status == TechnicalReadiness.READY) == (value.value != null)) { "technical readiness disagrees with value" }
    val recursive = recursiveHorizons[name]
    val horizon = recursive ?: rollingHorizons.getValue(name)
    val expected =
      if (isV3 || isV4) {
        when {
          name in sessionFields -> {
            val sessionReady = if (isV4) v4SessionContinuous else complete
            if (sessionReady) TechnicalReadiness.READY else TechnicalReadiness.GAP
          }
          contiguousSuffixLength >= horizon -> TechnicalReadiness.READY
          elapsedMinutes < horizon -> TechnicalReadiness.WARMING
          else -> TechnicalReadiness.GAP
        }
      } else {
        when {
          recursive != null && !complete -> TechnicalReadiness.GAP
          times.size < horizon -> TechnicalReadiness.WARMING
          times.takeLast(horizon).zipWithNext().any { (a, b) -> b - a != 60_000L } -> TechnicalReadiness.GAP
          else -> TechnicalReadiness.READY
        }
      }
    val weighted = name.startsWith("weightedClose") || name.startsWith("vwap")
    require(
      value.status == expected || (
        expected == TechnicalReadiness.READY && weighted &&
          (value.status == TechnicalReadiness.ZERO_VOLUME || (name.startsWith("vwap") && value.status == TechnicalReadiness.SOURCE_MISSING))
      ),
    ) {
      "technical readiness disagrees with input coverage"
    }
    if (isV4 && v4CurrentMinuteTraded && weighted) {
      require(value.status != TechnicalReadiness.ZERO_VOLUME) { "traded current minute cannot report zero volume" }
    }
    value.value?.let { number ->
      require(
        number.matches(Regex("0|-?[1-9][0-9]*")) &&
          number.toLongOrNull()?.let { it in -9_007_199_254_740_991L..9_007_199_254_740_991L } == true,
      ) {
        "invalid technical value"
      }
      val signed = name in setOf("macdPriceMicros", "macdSignalPriceMicros", "macdHistogramPriceMicros", "bollingerLowerPriceMicros")
      require(signed || number.toLong() >= 0) { "negative unsigned technical value" }
      require(name != "rsi14Micros" || number.toLong() <= 100_000_000) { "RSI outside percentage range" }
    }
  }
  if (isV4) {
    val expectedCarriedForward =
      material.values.vwapSessionPriceMicros.status == TechnicalReadiness.READY &&
        (v4MissingMinutes > 0 || !v4CurrentMinuteTraded)
    require(v4SessionVwapCarriedForward == expectedCarriedForward) { "v4 sessionVwapCarriedForward disagrees with coverage" }
  }
  return ArchivedMarketFeature(
    feature.featureId,
    material.universeId,
    material.universeSymbolHash,
    material.feed,
    material.symbol,
    material.windowEndMs,
    feature.computedAtMs,
    archivedAtMs,
    record.topic,
    record.partition,
    record.offset,
    record.value,
  )
}
