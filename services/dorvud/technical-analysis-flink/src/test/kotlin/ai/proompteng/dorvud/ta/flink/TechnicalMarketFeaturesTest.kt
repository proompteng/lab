package ai.proompteng.dorvud.ta.flink

import kotlinx.serialization.json.Json
import org.apache.flink.api.common.typeinfo.Types
import org.apache.flink.api.java.functions.KeySelector
import org.apache.flink.streaming.api.operators.KeyedProcessOperator
import org.apache.flink.streaming.runtime.streamrecord.StreamRecord
import org.apache.flink.streaming.util.KeyedOneInputStreamOperatorTestHarness
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

@OptIn(kotlinx.serialization.ExperimentalSerializationApi::class)
class TechnicalMarketFeaturesTest {
  private val archiveJson = Json { encodeDefaults = true }
  private val start = Instant.parse("2026-09-11T13:30:00Z")
  private val computed = start.plusSeconds(24 * 3600).toEpochMilli()

  private fun bar(
    index: Int,
    close: Double = 100.0,
  ) = IntradayBarRecord(
    provider = "alpaca",
    universeId = "test-equity-v1",
    universeSymbolHash = canonicalSymbolHash(listOf("AAPL")),
    feed = "iex",
    channel = "bars",
    marketSession = "regular",
    delayClass = "real_time_exchange_only",
    symbol = "AAPL",
    eventTime = start.plusSeconds(index * 60L),
    ingestionTime = start.plusSeconds((index + 1) * 60L + 1),
    sourceTopic = "torghut.bars.1m.v1",
    sourcePartition = 0,
    sourceOffset = index.toLong(),
    final = true,
    open = close,
    high = close + 1,
    low = close - 1,
    close = close,
    volume = 2.0,
    vwap = close - 0.5,
    tradeCount = 2,
    schemaVersion = 1,
  )

  private fun calculate(
    bars: List<IntradayBarRecord>,
    computedAtMs: Long = computed,
  ): TechnicalFeatureTransition =
    bars.fold(
      TechnicalFeatureTransition(TechnicalFeatureState(), null),
    ) { state, bar -> advanceTechnicalFeature(state.state, bar, computedAtMs, "a".repeat(40)) }

  private fun ready(value: String) = TechnicalFeatureValue(TechnicalReadiness.READY, value)

  @Test fun `constant series has literal golden values and separate source VWAP`() {
    val feature = assertNotNull(calculate((0..60).map { bar(it) }).feature)
    assertEquals(
      TechnicalMarketValues(
        ready("100000000"),
        ready("100000000"),
        ready("0"),
        ready("0"),
        ready("0"),
        ready("0"),
        ready("100000000"),
        ready("100000000"),
        ready("100000000"),
        ready("100000000"),
        ready("100000000"),
        ready("99500000"),
        ready("99500000"),
        ready("0"),
      ),
      feature.material.values,
    )
    assertEquals(61, feature.material.inputs.size)
    assertEquals(start.toEpochMilli(), feature.material.windowStartMs)
    assertEquals(start.plusSeconds(61 * 60).toEpochMilli(), feature.material.windowEndMs)
    assertEquals(computed, feature.computedAtMs)
    val fixture = java.io.File("../../bayn/src/market-data/features/fixtures/technical-indicators-v3.json")
    val json =
      Json {
        encodeDefaults = true
        prettyPrint = true
        prettyPrintIndent = "  "
      }
    if (System.getProperty("writeMarketFeatureFixture") ==
      "true"
    ) {
      fixture.writeText(json.encodeToString(TechnicalMarketFeature.serializer(), feature) + "\n")
    }
    assertEquals(Json.parseToJsonElement(fixture.readText()), json.encodeToJsonElement(TechnicalMarketFeature.serializer(), feature))
  }

  @Test fun `readiness follows declared horizons and never publishes warmup values`() {
    var state = TechnicalFeatureState()
    for (index in 0..60) {
      val transition = advanceTechnicalFeature(state, bar(index), computed, "a".repeat(40))
      state = transition.state
      val values = assertNotNull(transition.feature).material.values
      for ((minimum, value) in listOf(
        12 to values.ema12PriceMicros,
        26 to values.ema26PriceMicros,
        34 to values.macdPriceMicros,
        15 to values.rsi14Micros,
        20 to values.bollingerMiddlePriceMicros,
        5 to values.weightedClose5mPriceMicros,
        61 to values.realizedVolatility60ReturnsPpm,
      )) {
        assertEquals(if (index + 1 >= minimum) TechnicalReadiness.READY else TechnicalReadiness.WARMING, value.status)
        if (index + 1 < minimum) assertNull(value.value)
      }
    }
  }

  @Test fun `gap repair and early correction reproduce canonical full session state`() {
    val source = (0..120).map { bar(it, 100.0 + kotlin.math.sin(it.toDouble())) }
    val incomplete = calculate(source.filterIndexed { index, _ -> index != 3 })
    val values = assertNotNull(incomplete.feature).material.values
    assertEquals(TechnicalReadiness.READY, values.ema12PriceMicros.status)
    assertEquals(TechnicalReadiness.READY, values.ema26PriceMicros.status)
    assertEquals(TechnicalReadiness.READY, values.macdPriceMicros.status)
    assertEquals(TechnicalReadiness.READY, values.rsi14Micros.status)
    assertEquals(TechnicalReadiness.GAP, values.vwapSessionPriceMicros.status)
    assertEquals(TechnicalReadiness.GAP, values.weightedCloseSessionPriceMicros.status)
    assertEquals(TechnicalReadiness.READY, values.bollingerMiddlePriceMicros.status)
    assertEquals(TechnicalReadiness.READY, values.realizedVolatility60ReturnsPpm.status)
    val postGapValues = assertNotNull(calculate(source.drop(4)).feature).material.values
    assertEquals(postGapValues.ema12PriceMicros, values.ema12PriceMicros)
    assertEquals(postGapValues.ema26PriceMicros, values.ema26PriceMicros)
    assertEquals(postGapValues.macdPriceMicros, values.macdPriceMicros)
    assertEquals(postGapValues.rsi14Micros, values.rsi14Micros)
    val repaired = advanceTechnicalFeature(incomplete.state, source[3], computed, "a".repeat(40))
    assertEquals(calculate(source), repaired)
    assertNotEquals(
      incomplete.feature
        ?.material
        ?.values
        ?.ema26PriceMicros,
      repaired.feature
        ?.material
        ?.values
        ?.ema26PriceMicros,
    )
    val correction = source[0].copy(close = 99.0, low = 99.0, sourceOffset = 999, ingestionTime = start.plusSeconds(121 * 60))
    val revised = advanceTechnicalFeature(repaired.state, correction, computed, "a".repeat(40))
    assertEquals(calculate(listOf(correction) + source.drop(1)), revised)
    assertNotEquals(repaired.feature?.featureId, revised.feature?.featureId)
    assertNotEquals(
      repaired.feature
        ?.material
        ?.values
        ?.ema26PriceMicros,
      revised.feature
        ?.material
        ?.values
        ?.ema26PriceMicros,
    )
  }

  @Test fun `missing VWAP and zero volume are distinct from numerical zero`() {
    val missing = assertNotNull(calculate((0..4).map { bar(it).copy(vwap = null) }).feature).material.values
    assertEquals(TechnicalReadiness.SOURCE_MISSING, missing.vwap5mPriceMicros.status)
    assertNull(missing.vwap5mPriceMicros.value)
    assertEquals(ready("100000000"), missing.weightedClose5mPriceMicros)
    val zero = assertNotNull(calculate((0..4).map { bar(it).copy(volume = 0.0, vwap = null) }).feature).material.values
    assertEquals(TechnicalReadiness.ZERO_VOLUME, zero.vwap5mPriceMicros.status)
    assertEquals(TechnicalReadiness.ZERO_VOLUME, zero.weightedCloseSessionPriceMicros.status)
  }

  @Test fun `archive validates definition provenance readiness and preserves exact payload`() {
    val feature = assertNotNull(calculate((0..60).map { bar(it) }).feature)
    val route =
      mapOf(
        "torghut.bars.1m.v1" to
          ArchiveRoute(
            "iex",
            ArchiveUniverse("test-equity-v1", canonicalSymbolHash(listOf("AAPL")), setOf("AAPL")),
          ),
      )

    fun record(value: TechnicalMarketFeature) =
      ArchiveKafkaRecord(
        "torghut.technical-features.v1",
        2,
        123,
        archiveJson.encodeToString(TechnicalMarketFeature.serializer(), value),
      )
    val source = record(feature)
    val archived = decodeArchivedTechnicalFeature(source, route, computed + 100)
    assertEquals(source.value, archived.payload)
    assertEquals(123, archived.sourceOffset)
    assertEquals(feature.featureId, archived.featureId)

    fun rehash(material: TechnicalMarketFeatureMaterial) =
      feature.copy(
        material = material,
        featureId = featureHash(archiveJson.encodeToJsonElement(TechnicalMarketFeatureMaterial.serializer(), material)),
      )
    val invalid =
      listOf(
        feature.copy(featureId = "f".repeat(64)),
        rehash(feature.material.copy(definitionHash = "f".repeat(64))),
        rehash(feature.material.copy(inputs = feature.material.inputs.reversed())),
        rehash(feature.material.copy(values = feature.material.values.copy(ema12PriceMicros = ready("-1")))),
        rehash(feature.material.copy(values = feature.material.values.copy(rsi14Micros = ready("100000001")))),
        rehash(
          feature.material.copy(
            values = feature.material.values.copy(ema12PriceMicros = TechnicalFeatureValue(TechnicalReadiness.WARMING)),
          ),
        ),
      )
    invalid.forEach { assertFailsWith<IllegalArgumentException> { decodeArchivedTechnicalFeature(record(it), route, computed + 100) } }
    assertFailsWith<IllegalArgumentException> { decodeArchivedTechnicalFeature(source, emptyMap(), computed + 100) }
    assertFailsWith<IllegalArgumentException> { decodeArchivedTechnicalFeature(source, route, computed - 5001) }
  }

  @Test fun `published recursive values match pinned TA4J through a full session`() {
    val series = org.ta4j.core.BaseBarSeries("published-reference")
    val close =
      org.ta4j.core.indicators.helpers
        .ClosePriceIndicator(series)
    val ema12 =
      org.ta4j.core.indicators
        .EMAIndicator(close, 12)
    val ema26 =
      org.ta4j.core.indicators
        .EMAIndicator(close, 26)
    val macd =
      org.ta4j.core.indicators
        .MACDIndicator(close, 12, 26)
    val signal =
      org.ta4j.core.indicators
        .EMAIndicator(macd, 9)
    val rsi =
      org.ta4j.core.indicators
        .RSIIndicator(close, 14)
    var state = TechnicalFeatureState()
    for (index in 0..389) {
      val price = 100 + index * 0.05 + kotlin.math.sin(index.toDouble())
      val bar = bar(index, price)
      series.addBar(
        org.ta4j.core.BaseBar(
          java.time.Duration.ofMinutes(1),
          bar.eventTime.plusSeconds(60).atZone(java.time.ZoneOffset.UTC),
          price,
          price,
          price,
          price,
          bar.volume,
        ),
      )
      val transition = advanceTechnicalFeature(state, bar, computed, "a".repeat(40))
      state = transition.state
      val values = assertNotNull(transition.feature).material.values
      for ((expected, actual) in listOf(
        ema12.getValue(index).doubleValue() to values.ema12PriceMicros,
        ema26.getValue(index).doubleValue() to values.ema26PriceMicros,
        macd.getValue(index).doubleValue() to values.macdPriceMicros,
        signal.getValue(index).doubleValue() to values.macdSignalPriceMicros,
        rsi.getValue(index).doubleValue() to values.rsi14Micros,
      )) {
        if (actual.status == TechnicalReadiness.READY) assertEquals(expected, assertNotNull(actual.value).toDouble() / 1_000_000, 0.000001)
      }
    }
  }

  @Test fun `malformed computation bounds are rejected without erasing state`() {
    val state = calculate((0..29).map { bar(it) }).state
    val rejected = processTechnicalFeature(state, bar(30), Long.MAX_VALUE, "a".repeat(40))
    assertEquals(state, rejected.state)
    assertNull(rejected.feature)
    assertNotNull(rejected.rejection)
    assertFailsWith<IllegalArgumentException> {
      RollingMarketFeatureConfig.fromEnv(mapOf("TA_TECHNICAL_FEATURES_TOPIC" to "technical"))
    }
  }

  @Test fun `checkpoint restoration preserves canonical corrections and session isolation`() {
    val complete = calculate((0..389).map { bar(it) })
    val serializer =
      org.apache.flink.api.java.typeutils.runtime.kryo.KryoSerializer(
        TechnicalFeatureState::class.java,
        org.apache.flink.api.common.serialization
          .SerializerConfigImpl(),
      )
    val output =
      org.apache.flink.core.memory
        .DataOutputSerializer(4096)
    serializer.serialize(complete.state, output)
    val restored =
      serializer.deserialize(
        org.apache.flink.core.memory
          .DataInputDeserializer(output.copyOfBuffer),
      )
    assertEquals(complete.state, restored)
    val correction = bar(0, 101.0).copy(ingestionTime = start.plusSeconds(390 * 60), sourceOffset = 999)
    assertEquals(
      advanceTechnicalFeature(complete.state, correction, computed, "a".repeat(40)),
      advanceTechnicalFeature(restored, correction, computed, "a".repeat(40)),
    )
    val next = bar(0).copy(eventTime = start.plusSeconds(86400), ingestionTime = start.plusSeconds(86461), sourceOffset = 1000)
    val nextState = advanceTechnicalFeature(restored, next, computed + 86400_000, "a".repeat(40)).state
    assertEquals(1, nextState.bars.size)
    assertEquals(nextState, advanceTechnicalFeature(nextState, bar(389), computed + 86400_000, "a".repeat(40)).state)
    assertEquals(restored, processTechnicalFeature(restored, correction.copy(high = -1.0), computed, "a".repeat(40)).state)
    assertNull(advanceTechnicalFeature(restored, bar(389), computed, "a".repeat(40)).feature)
  }

  @Test fun `technical readiness restarts in each segment without changing regular math`() {
    val pre =
      bar(
        0,
      ).copy(
        eventTime = Instant.parse("2026-09-11T12:00:00Z"),
        ingestionTime = Instant.parse("2026-09-11T12:01:01Z"),
        marketSession = "pre",
      )
    val first = advanceTechnicalFeature(TechnicalFeatureState(), pre, computed, "a".repeat(40))
    val premarket = assertNotNull(first.feature).material
    assertEquals(1, premarket.inputs.size)
    assertEquals(TechnicalReadiness.WARMING, premarket.values.ema12PriceMicros.status)
    val regular = advanceTechnicalFeature(first.state, bar(0), computed, "a".repeat(40))
    val opening = assertNotNull(regular.feature).material
    assertEquals(1, opening.inputs.size)
    assertEquals(start.toEpochMilli(), opening.windowStartMs)
    val correction = advanceTechnicalFeature(regular.state, pre.copy(sourceOffset = 100), computed, "a".repeat(40))
    assertEquals(regular.state, correction.state)
    assertNull(correction.feature)
  }

  private fun technicalHarness(revision: String = "a".repeat(40)) =
    KeyedOneInputStreamOperatorTestHarness(
      KeyedProcessOperator(TechnicalMarketFeatureFunction(revision)),
      KeySelector<IntradayBarRecord, String> { rollingFeatureKey(it) },
      Types.STRING,
    )

  private fun statusMap(values: TechnicalMarketValues): Map<String, TechnicalReadiness> {
    val fields =
      mapOf(
        "ema12PriceMicros" to values.ema12PriceMicros,
        "ema26PriceMicros" to values.ema26PriceMicros,
        "macdPriceMicros" to values.macdPriceMicros,
        "macdSignalPriceMicros" to values.macdSignalPriceMicros,
        "macdHistogramPriceMicros" to values.macdHistogramPriceMicros,
        "rsi14Micros" to values.rsi14Micros,
        "bollingerMiddlePriceMicros" to values.bollingerMiddlePriceMicros,
        "bollingerUpperPriceMicros" to values.bollingerUpperPriceMicros,
        "bollingerLowerPriceMicros" to values.bollingerLowerPriceMicros,
        "weightedClose5mPriceMicros" to values.weightedClose5mPriceMicros,
        "weightedCloseSessionPriceMicros" to values.weightedCloseSessionPriceMicros,
        "vwap5mPriceMicros" to values.vwap5mPriceMicros,
        "vwapSessionPriceMicros" to values.vwapSessionPriceMicros,
        "realizedVolatility60ReturnsPpm" to values.realizedVolatility60ReturnsPpm,
      )
    fields.forEach { (name, field) ->
      if (field.status == TechnicalReadiness.READY) {
        assertNotNull(field.value, "$name must carry a value when READY")
      } else {
        assertNull(field.value, "$name must stay null when ${field.status}")
      }
    }
    return fields.mapValues { (_, field) -> field.status }
  }

  private fun winterBar(
    sessionStart: Instant,
    symbol: String,
    index: Int,
    close: Double,
    offset: Long = index.toLong(),
    ingestionTime: Instant = sessionStart.plusSeconds((index + 1) * 60L + 1),
    channel: String = "bars",
  ) = IntradayBarRecord(
    provider = "alpaca",
    universeId = "test-equity-v1",
    universeSymbolHash = canonicalSymbolHash(listOf(symbol)),
    feed = "iex",
    channel = channel,
    marketSession = "regular",
    delayClass = "real_time_exchange_only",
    symbol = symbol,
    eventTime = sessionStart.plusSeconds(index * 60L),
    ingestionTime = ingestionTime,
    sourceTopic = "torghut.bars.1m.v1",
    sourcePartition = 0,
    sourceOffset = offset,
    final = true,
    open = close,
    high = close + 1,
    low = close - 1,
    close = close,
    volume = 2.0,
    vwap = close - 0.5,
    tradeCount = 2,
    schemaVersion = 1,
  )

  private fun technicalRoute(symbol: String) =
    mapOf(
      "torghut.bars.1m.v1" to
        ArchiveRoute(
          "iex",
          ArchiveUniverse("test-equity-v1", canonicalSymbolHash(listOf(symbol)), setOf(symbol)),
        ),
    )

  private fun assertArchivedTechnicalFeatureValid(
    feature: TechnicalMarketFeature,
    symbol: String,
    archivedAtMs: Long,
  ) {
    val encoded = archiveJson.encodeToString(TechnicalMarketFeature.serializer(), feature)
    val record = ArchiveKafkaRecord("torghut.technical-features.v1", 0, 1L, encoded)
    val archived = decodeArchivedTechnicalFeature(record, technicalRoute(symbol), archivedAtMs)
    assertEquals(feature.featureId, archived.featureId)
  }

  @Test fun `Flink operator reproduces Dec 29 gaps and repairs all fourteen values`() {
    val winterOpen = Instant.parse("2026-12-29T14:30:00Z")
    val missingIndices = setOf(5, 63, 66, 133, 190, 199, 204)
    val source = (0..212).map { winterBar(winterOpen, "SMH", it, 240.0 + it * 0.03 + kotlin.math.sin(it.toDouble())) }
    val recursiveFields =
      setOf(
        "ema12PriceMicros",
        "ema26PriceMicros",
        "macdPriceMicros",
        "macdSignalPriceMicros",
        "macdHistogramPriceMicros",
        "rsi14Micros",
      )
    val sessionFields = setOf("weightedCloseSessionPriceMicros", "vwapSessionPriceMicros")
    val rolling5mFields = setOf("weightedClose5mPriceMicros", "vwap5mPriceMicros")
    val bollingerFields = setOf("bollingerMiddlePriceMicros", "bollingerUpperPriceMicros", "bollingerLowerPriceMicros")
    val end1532Ms = Instant.parse("2026-12-29T15:32:00Z").toEpochMilli()
    val end1803Ms = Instant.parse("2026-12-29T18:03:00Z").toEpochMilli()

    val (snapshot, at1532, preRepair1803) =
      technicalHarness().use { h ->
        h.open()
        source
          .filterIndexed { index, _ -> index !in missingIndices }
          .forEach { record ->
            h.setProcessingTime(record.ingestionTime.toEpochMilli() + 50)
            h.processElement(StreamRecord(record))
          }
        val emitted = h.extractOutputValues()
        val cut1532 = emitted.single { it.material.windowEndMs == end1532Ms }
        assertEquals(61, cut1532.material.inputs.size)
        assertEquals(winterOpen.toEpochMilli(), cut1532.material.windowStartMs)
        assertEquals("2026-12-29", cut1532.material.sessionDate)
        val statuses1532 = statusMap(cut1532.material.values)
        assertEquals(
          recursiveFields + bollingerFields + rolling5mFields,
          statuses1532.filterValues { it == TechnicalReadiness.READY }.keys,
        )
        assertEquals(
          sessionFields + "realizedVolatility60ReturnsPpm",
          statuses1532.filterValues { it == TechnicalReadiness.GAP }.keys,
        )

        val cut1803 = emitted.single { it.material.windowEndMs == end1803Ms }
        assertEquals(206, cut1803.material.inputs.size)
        val statuses1803 = statusMap(cut1803.material.values)
        assertEquals(rolling5mFields, statuses1803.filterValues { it == TechnicalReadiness.READY }.keys)
        assertEquals(12, statuses1803.count { it.value == TechnicalReadiness.GAP })

        val snapshotTime = source.last().ingestionTime.toEpochMilli() + 100
        Triple(h.snapshot(1, snapshotTime), cut1532, cut1803)
      }

    val lateOrder = listOf(204, 199, 133, 66, 190, 63, 5)
    val lateBase = Instant.parse("2026-12-29T18:04:00Z")
    val lateBarsByIndex =
      lateOrder.mapIndexed { step, index ->
        val lateIngest = lateBase.plusSeconds(step + 1L)
        index to source[index].copy(ingestionTime = lateIngest, sourceOffset = 500L + step)
      }
    val repaired =
      technicalHarness().use { h ->
        h.initializeState(snapshot)
        h.open()
        lateBarsByIndex.forEachIndexed { step, (_, lateBar) ->
          val processingMs = lateBar.ingestionTime.toEpochMilli() + 50
          h.setProcessingTime(processingMs)
          h.processElement(StreamRecord(lateBar))
          if (step == lateBarsByIndex.lastIndex - 1) {
            val stillMissingOpenGap = h.extractOutputValues().last()
            val partialStatuses = statusMap(stillMissingOpenGap.material.values)
            assertEquals(212, stillMissingOpenGap.material.inputs.size)
            assertTrue(
              (recursiveFields + bollingerFields + rolling5mFields + "realizedVolatility60ReturnsPpm").all {
                partialStatuses[it] == TechnicalReadiness.READY
              },
            )
            assertTrue(sessionFields.all { partialStatuses[it] == TechnicalReadiness.GAP })
          }
        }
        h.extractOutputValues().last()
      }

    assertEquals(213, repaired.material.inputs.size)
    assertEquals(end1803Ms, repaired.material.windowEndMs)
    assertTrue(statusMap(repaired.material.values).values.all { it == TechnicalReadiness.READY })

    val lateMap = lateBarsByIndex.toMap()
    val canonicalFull = source.mapIndexed { index, record -> lateMap[index] ?: record }
    val expected = assertNotNull(calculate(canonicalFull, repaired.computedAtMs).feature)
    assertEquals(expected.material, repaired.material)
    assertEquals(expected.featureId, repaired.featureId)
    assertNotEquals(at1532.featureId, repaired.featureId)
    assertNotEquals(preRepair1803.featureId, repaired.featureId)
    assertTrue(preRepair1803.computedAtMs < repaired.computedAtMs)
    assertArchivedTechnicalFeatureValid(repaired, "SMH", repaired.computedAtMs + 100)
  }

  @Test fun `late opening bar out-of-order receipt and stale revisions preserve canonical fourteen values`() {
    val winterOpen = Instant.parse("2026-12-29T14:30:00Z")
    val source = (0..62).map { winterBar(winterOpen, "QQQ", it, 510.0 + it * 0.04 + kotlin.math.cos(it.toDouble())) }
    val recursiveFields =
      setOf(
        "ema12PriceMicros",
        "ema26PriceMicros",
        "macdPriceMicros",
        "macdSignalPriceMicros",
        "macdHistogramPriceMicros",
        "rsi14Micros",
      )
    val sessionFields = setOf("weightedCloseSessionPriceMicros", "vwapSessionPriceMicros")
    val rolling5mAndBollinger =
      setOf(
        "bollingerMiddlePriceMicros",
        "bollingerUpperPriceMicros",
        "bollingerLowerPriceMicros",
        "weightedClose5mPriceMicros",
        "vwap5mPriceMicros",
      )

    technicalHarness().use { h ->
      h.open()
      source.subList(1, 61).forEach { record ->
        h.setProcessingTime(record.ingestionTime.toEpochMilli() + 50)
        h.processElement(StreamRecord(record))
      }
      val missingOpen = h.extractOutputValues().last()
      val missingOpenStatuses = statusMap(missingOpen.material.values)
      assertEquals(60, missingOpen.material.inputs.size)
      assertTrue(sessionFields.all { missingOpenStatuses[it] == TechnicalReadiness.GAP })
      assertTrue((recursiveFields + rolling5mAndBollinger).all { missingOpenStatuses[it] == TechnicalReadiness.READY })
      assertEquals(TechnicalReadiness.GAP, missingOpenStatuses["realizedVolatility60ReturnsPpm"])

      val lateOpen =
        source[0].copy(
          channel = "updatedBars",
          sourceOffset = 700L,
          ingestionTime = source[60].ingestionTime.plusSeconds(10),
        )
      h.setProcessingTime(lateOpen.ingestionTime.toEpochMilli() + 50)
      h.processElement(StreamRecord(lateOpen))
      val afterLateOpen = h.extractOutputValues().last()
      val expectedAt60 = assertNotNull(calculate(listOf(lateOpen) + source.subList(1, 61), afterLateOpen.computedAtMs).feature)
      assertTrue(statusMap(afterLateOpen.material.values).values.all { it == TechnicalReadiness.READY })
      assertEquals(expectedAt60.material, afterLateOpen.material)

      val outputCountBeforeNoise = h.extractOutputValues().size
      h.processElement(StreamRecord(source[0]))
      h.processElement(StreamRecord(source[61].copy(high = -1.0, sourceOffset = 701L)))
      assertEquals(outputCountBeforeNoise, h.extractOutputValues().size)

      h.setProcessingTime(source[62].ingestionTime.toEpochMilli() + 50)
      h.processElement(StreamRecord(source[62]))
      val gappedTail = h.extractOutputValues().last()
      val gappedStatuses = statusMap(gappedTail.material.values)
      assertEquals(14, gappedStatuses.count { it.value == TechnicalReadiness.GAP })

      val lateBar61 = source[61].copy(ingestionTime = source[62].ingestionTime.plusSeconds(2))
      h.setProcessingTime(lateBar61.ingestionTime.toEpochMilli() + 50)
      h.processElement(StreamRecord(lateBar61))
      val repaired = h.extractOutputValues().last()
      val canonicalSeries = listOf(lateOpen) + source.subList(1, 61) + lateBar61 + source[62]
      val expectedFinal = assertNotNull(calculate(canonicalSeries, repaired.computedAtMs).feature)
      assertTrue(statusMap(repaired.material.values).values.all { it == TechnicalReadiness.READY })
      assertEquals(expectedFinal.material, repaired.material)
      assertEquals(expectedFinal.featureId, repaired.featureId)
      assertNotEquals(gappedTail.featureId, repaired.featureId)
      assertArchivedTechnicalFeatureValid(repaired, "QQQ", repaired.computedAtMs + 100)
    }
  }

  @Test fun `v3 recovers recursive indicators at exact post-gap contiguous thresholds and matches TA4J`() {
    val winterOpen = Instant.parse("2026-12-30T14:30:00Z")
    val winterComputed = winterOpen.plusSeconds(24 * 3600).toEpochMilli()
    val gapIndex = 5
    val series = (0..45).map { winterBar(winterOpen, "META", it, 700.0 + it * 0.08 + kotlin.math.sin(it.toDouble())) }
    var state = TechnicalFeatureState()
    val byIndex = mutableMapOf<Int, TechnicalMarketValues>()
    series.filterIndexed { index, _ -> index != gapIndex }.forEach { record ->
      val idx = ((record.eventTime.toEpochMilli() - winterOpen.toEpochMilli()) / 60_000L).toInt()
      val transition = advanceTechnicalFeature(state, record, winterComputed, "a".repeat(40))
      state = transition.state
      byIndex[idx] = assertNotNull(transition.feature).material.values
    }

    fun expectedAt(
      contiguousCount: Int,
      horizon: Int,
      elapsed: Int,
    ): TechnicalReadiness =
      when {
        contiguousCount >= horizon -> TechnicalReadiness.READY
        elapsed < horizon -> TechnicalReadiness.WARMING
        else -> TechnicalReadiness.GAP
      }
    for (idx in (gapIndex + 1)..45) {
      val contiguous = idx - gapIndex
      val elapsed = idx + 1
      val values = byIndex.getValue(idx)
      statusMap(values)
      assertEquals(expectedAt(contiguous, 12, elapsed), values.ema12PriceMicros.status)
      assertEquals(expectedAt(contiguous, 15, elapsed), values.rsi14Micros.status)
      assertEquals(expectedAt(contiguous, 20, elapsed), values.bollingerMiddlePriceMicros.status)
      assertEquals(expectedAt(contiguous, 26, elapsed), values.ema26PriceMicros.status)
      assertEquals(expectedAt(contiguous, 34, elapsed), values.macdPriceMicros.status)
      assertEquals(expectedAt(contiguous, 34, elapsed), values.macdSignalPriceMicros.status)
      assertEquals(expectedAt(contiguous, 34, elapsed), values.macdHistogramPriceMicros.status)
      assertEquals(TechnicalReadiness.GAP, values.vwapSessionPriceMicros.status)
      assertEquals(TechnicalReadiness.GAP, values.weightedCloseSessionPriceMicros.status)
    }

    val ta4jSeries = org.ta4j.core.BaseBarSeries("post-gap-reference")
    val close =
      org.ta4j.core.indicators.helpers
        .ClosePriceIndicator(ta4jSeries)
    val ema12 =
      org.ta4j.core.indicators
        .EMAIndicator(close, 12)
    val ema26 =
      org.ta4j.core.indicators
        .EMAIndicator(close, 26)
    val macd =
      org.ta4j.core.indicators
        .MACDIndicator(close, 12, 26)
    val signal =
      org.ta4j.core.indicators
        .EMAIndicator(macd, 9)
    val rsi =
      org.ta4j.core.indicators
        .RSIIndicator(close, 14)
    series.drop(gapIndex + 1).forEachIndexed { offset, bar ->
      ta4jSeries.addBar(
        org.ta4j.core.BaseBar(
          java.time.Duration.ofMinutes(1),
          bar.eventTime.plusSeconds(60).atZone(java.time.ZoneOffset.UTC),
          bar.open,
          bar.high,
          bar.low,
          bar.close,
          bar.volume,
        ),
      )
      val values = byIndex.getValue(gapIndex + 1 + offset)
      for ((expected, actual) in listOf(
        ema12.getValue(offset).doubleValue() to values.ema12PriceMicros,
        ema26.getValue(offset).doubleValue() to values.ema26PriceMicros,
        macd.getValue(offset).doubleValue() to values.macdPriceMicros,
        signal.getValue(offset).doubleValue() to values.macdSignalPriceMicros,
        rsi.getValue(offset).doubleValue() to values.rsi14Micros,
      )) {
        if (actual.status == TechnicalReadiness.READY) {
          assertEquals(expected, assertNotNull(actual.value).toDouble() / 1_000_000, 0.000001)
        }
      }
    }
  }

  @Test fun `archive accepts historical v2 and rejects cross-version readiness forgery`() {
    val v2FixtureText = java.io.File("../../bayn/src/market-data/features/fixtures/technical-indicators-v1.json").readText()
    val v2Feature = Json.decodeFromString(TechnicalMarketFeature.serializer(), v2FixtureText)
    val v2Route =
      mapOf(
        "torghut.bars.1m.v1" to
          ArchiveRoute(
            "iex",
            ArchiveUniverse(v2Feature.material.universeId, v2Feature.material.universeSymbolHash, setOf(v2Feature.material.symbol)),
          ),
      )
    val archivedV2 =
      decodeArchivedTechnicalFeature(
        ArchiveKafkaRecord("torghut.technical-features.v1", 0, 1L, v2FixtureText),
        v2Route,
        v2Feature.computedAtMs + 100,
      )
    assertEquals(TECHNICAL_FEATURE_DEFINITION_V2, v2Feature.material.definitionId)
    assertEquals(v2Feature.featureId, archivedV2.featureId)

    val winterOpen = Instant.parse("2026-12-30T14:30:00Z")
    val winterComputed = winterOpen.plusSeconds(24 * 3600).toEpochMilli()
    val gappedBars = (1..60).map { winterBar(winterOpen, "META", it, 700.0 + it * 0.05) }
    val gappedV3 = assertNotNull(calculate(gappedBars, winterComputed).feature)
    assertArchivedTechnicalFeatureValid(gappedV3, "META", gappedV3.computedAtMs + 100)

    fun rehash(
      feature: TechnicalMarketFeature,
      material: TechnicalMarketFeatureMaterial,
    ) = feature.copy(
      material = material,
      featureId = featureHash(archiveJson.encodeToJsonElement(TechnicalMarketFeatureMaterial.serializer(), material)),
    )
    val forgedV2Ready =
      rehash(
        gappedV3,
        gappedV3.material.copy(
          definitionId = TECHNICAL_FEATURE_DEFINITION_V2,
          definitionHash = technicalFeatureDefinitionHashV2(),
        ),
      )
    assertFailsWith<IllegalArgumentException> {
      decodeArchivedTechnicalFeature(
        ArchiveKafkaRecord(
          "torghut.technical-features.v1",
          0,
          2L,
          archiveJson.encodeToString(TechnicalMarketFeature.serializer(), forgedV2Ready),
        ),
        technicalRoute("META"),
        gappedV3.computedAtMs + 100,
      )
    }

    val forgedV3Warming =
      rehash(
        gappedV3,
        gappedV3.material.copy(
          values = gappedV3.material.values.copy(realizedVolatility60ReturnsPpm = TechnicalFeatureValue(TechnicalReadiness.WARMING)),
        ),
      )
    assertFailsWith<IllegalArgumentException> {
      decodeArchivedTechnicalFeature(
        ArchiveKafkaRecord(
          "torghut.technical-features.v1",
          0,
          3L,
          archiveJson.encodeToString(TechnicalMarketFeature.serializer(), forgedV3Warming),
        ),
        technicalRoute("META"),
        gappedV3.computedAtMs + 100,
      )
    }
  }

  @Test fun `reproduces 2026-12-30 quiet-minute recovery counts for META INTC and QQQ`() {
    val open = Instant.parse("2026-12-30T14:30:00Z")
    val winterComputed = open.plusSeconds(24 * 3600).toEpochMilli()

    fun readyCountAt(
      symbol: String,
      missingMinutesUtc: Set<Int>,
      lastMinuteOffset: Int,
      basePrice: Double,
    ): Map<String, TechnicalReadiness> {
      val bars =
        (0..lastMinuteOffset)
          .filter { it !in missingMinutesUtc }
          .map { winterBar(open, symbol, it, basePrice + it * 0.02) }
      return statusMap(assertNotNull(calculate(bars, winterComputed).feature).material.values)
    }
    // META missing 14:56 (index 26): at 18:18 (offset 227) 201 contiguous bars -> 12/14 READY.
    val meta1818 = readyCountAt("META", setOf(26), 227, 700.0)
    assertEquals(12, meta1818.count { it.value == TechnicalReadiness.READY })
    assertEquals(TechnicalReadiness.GAP, meta1818["vwapSessionPriceMicros"])
    assertEquals(TechnicalReadiness.GAP, meta1818["weightedCloseSessionPriceMicros"])

    // INTC missing 17:01 (151) and 17:22 (172): at 18:16 (offset 225) 53 contiguous bars -> 11/14 READY.
    val intc1816 = readyCountAt("INTC", setOf(151, 172), 225, 56.0)
    assertEquals(11, intc1816.count { it.value == TechnicalReadiness.READY })
    assertEquals(TechnicalReadiness.GAP, intc1816["realizedVolatility60ReturnsPpm"])

    // QQQ missing 14:53 (23), 16:22 (112), 16:26 (116), 16:58 (148), 17:19 (169), 18:04 (214), 18:09 (219):
    // at 15:31 (offset 60): 37 contiguous bars -> 11/14 READY; at 18:01 (offset 210): 41 contiguous -> 11/14 READY.
    val qqqGaps = setOf(23, 112, 116, 148, 169, 214, 219)
    val qqq1531 = readyCountAt("QQQ", qqqGaps, 60, 668.0)
    assertEquals(11, qqq1531.count { it.value == TechnicalReadiness.READY })
    assertEquals(TechnicalReadiness.GAP, qqq1531["realizedVolatility60ReturnsPpm"])
    val qqq1801 = readyCountAt("QQQ", qqqGaps, 210, 668.0)
    assertEquals(11, qqq1801.count { it.value == TechnicalReadiness.READY })
    assertEquals(TechnicalReadiness.GAP, qqq1801["realizedVolatility60ReturnsPpm"])
  }

  private fun calculateV4(
    bars: List<IntradayBarRecord>,
    computedAtMs: Long = computed,
  ): TechnicalFeatureTransition =
    bars.fold(
      TechnicalFeatureTransition(TechnicalFeatureState(), null),
    ) { state, bar ->
      advanceTechnicalFeature(
        state.state,
        bar,
        computedAtMs,
        "a".repeat(40),
        schemaVersion = TechnicalFeatureSchemaVersion.V4,
      )
    }

  @Test fun `schema version env flag defaults to v3 and opts into v4 fail-closed`() {
    assertEquals(TechnicalFeatureSchemaVersion.V3, parseTechnicalFeatureSchemaVersion(null))
    assertEquals(TechnicalFeatureSchemaVersion.V3, parseTechnicalFeatureSchemaVersion(""))
    assertEquals(TechnicalFeatureSchemaVersion.V3, parseTechnicalFeatureSchemaVersion("  "))
    assertEquals(TechnicalFeatureSchemaVersion.V3, parseTechnicalFeatureSchemaVersion("v3"))
    assertEquals(TechnicalFeatureSchemaVersion.V3, parseTechnicalFeatureSchemaVersion("V3"))
    assertEquals(TechnicalFeatureSchemaVersion.V3, parseTechnicalFeatureSchemaVersion(TECHNICAL_FEATURE_DEFINITION))
    assertEquals(TechnicalFeatureSchemaVersion.V4, parseTechnicalFeatureSchemaVersion("v4"))
    assertEquals(TechnicalFeatureSchemaVersion.V4, parseTechnicalFeatureSchemaVersion(" V4 "))
    assertEquals(TechnicalFeatureSchemaVersion.V4, parseTechnicalFeatureSchemaVersion(TECHNICAL_FEATURE_DEFINITION_V4))
    assertFailsWith<IllegalArgumentException> { parseTechnicalFeatureSchemaVersion("v5") }
    assertFailsWith<IllegalArgumentException> { parseTechnicalFeatureSchemaVersion("v2") }

    val baseEnv =
      mapOf(
        "TA_MARKET_FEATURES_TOPIC" to "torghut.market-features.v1",
        "TA_TECHNICAL_FEATURES_TOPIC" to "torghut.technical-features.v1",
        "ARCHIVE_CORE_UNIVERSE_ID" to "test-equity-v1",
        "ARCHIVE_CORE_UNIVERSE_SYMBOLS" to "AAPL",
        "ARCHIVE_CORE_UNIVERSE_SYMBOL_HASH" to canonicalSymbolHash(listOf("AAPL")),
        "ARCHIVE_CORE_FEED" to "iex",
        "ARCHIVE_CORE_BARS_TOPIC" to "torghut.bars.1m.v1",
        "TORGHUT_TA_COMMIT" to "a".repeat(40),
        "TA_FEATURE_RESTORE_TOPOLOGY" to FeatureRestoreTopology.ROLLING_FEATURES.name,
      )
    assertEquals(
      TechnicalFeatureSchemaVersion.V3,
      assertNotNull(RollingMarketFeatureConfig.fromEnv(baseEnv)).technicalFeatureSchemaVersion,
    )
    assertEquals(
      TechnicalFeatureSchemaVersion.V4,
      assertNotNull(
        RollingMarketFeatureConfig.fromEnv(baseEnv + (TECHNICAL_FEATURE_SCHEMA_VERSION_ENV to "v4")),
      ).technicalFeatureSchemaVersion,
    )
    assertFailsWith<IllegalArgumentException> {
      RollingMarketFeatureConfig.fromEnv(baseEnv + (TECHNICAL_FEATURE_SCHEMA_VERSION_ENV to "v99"))
    }
  }

  @Test fun `v4 constant series emits compact golden fixture and shrinks 390-bar payload under 2 KB`() {
    val bars61 = (0..60).map { bar(it) }
    val v3Feature = assertNotNull(calculate(bars61).feature)
    val v4Feature = assertNotNull(calculateV4(bars61).feature)
    assertEquals(TECHNICAL_FEATURE_DEFINITION_V4, v4Feature.material.definitionId)
    assertEquals(technicalFeatureDefinitionHashV4(), v4Feature.material.definitionHash)
    assertEquals(v3Feature.material.values, v4Feature.material.values)
    assertEquals(1, v4Feature.material.inputs.size)
    assertEquals(v3Feature.material.inputs.last(), v4Feature.material.inputs.single())
    assertEquals(61, v4Feature.material.inputCount)
    assertEquals(technicalInputRevisionSum(v3Feature.material.inputs), v4Feature.material.inputRevisionSum)
    assertEquals(61, v4Feature.material.suffixCount)
    assertEquals(true, v4Feature.material.openAnchored)
    assertEquals(0, v4Feature.material.maxGap)
    assertEquals(false, v4Feature.material.vwapCarried)
    assertEquals(true, v4Feature.material.barTraded)
    assertEquals(technicalInputsDigest(v3Feature.material.inputs), v4Feature.material.inputsDigest)
    assertArchivedTechnicalFeatureValid(v4Feature, "AAPL", v4Feature.computedAtMs + 100)

    // Ensure v3 JSON omits all v4-only keys completely.
    val v3Json = archiveJson.encodeToString(TechnicalMarketFeature.serializer(), v3Feature)
    assertTrue("inputsDigest" !in v3Json)
    assertTrue("inputCount" !in v3Json)
    assertTrue("inputRevisionSum" !in v3Json)
    assertTrue("vwapCarried" !in v3Json)

    val fixture = java.io.File("../../bayn/src/market-data/features/fixtures/technical-indicators-v4.json")
    val json =
      Json {
        encodeDefaults = true
        prettyPrint = true
        prettyPrintIndent = "  "
      }
    if (System.getProperty("writeMarketFeatureFixture") == "true") {
      fixture.writeText(json.encodeToString(TechnicalMarketFeature.serializer(), v4Feature) + "\n")
    }
    assertEquals(Json.parseToJsonElement(fixture.readText()), json.encodeToJsonElement(TechnicalMarketFeature.serializer(), v4Feature))

    val fullSession = (0..389).map { bar(it, 100.0 + it * 0.05) }
    val fullV3Feature = assertNotNull(calculate(fullSession).feature)
    val fullV3Bytes = archiveJson.encodeToString(TechnicalMarketFeature.serializer(), fullV3Feature).toByteArray().size
    val fullV4Feature = assertNotNull(calculateV4(fullSession).feature)
    val fullV4Bytes = archiveJson.encodeToString(TechnicalMarketFeature.serializer(), fullV4Feature).toByteArray().size
    assertTrue(fullV3Bytes > 80_000, "expected v3 390-bar payload > 80 KB, got $fullV3Bytes")
    assertTrue(fullV4Bytes < 2_200, "expected v4 390-bar payload < 2.2 KB, got $fullV4Bytes")
    assertTrue(fullV3Bytes / fullV4Bytes >= 40, "expected >= 40x payload reduction, got ${fullV3Bytes / fullV4Bytes}x")
    assertArchivedTechnicalFeatureValid(fullV4Feature, "AAPL", fullV4Feature.computedAtMs + 100)
  }

  @Test fun `v4 carries forward session VWAP across isolated zero-volume gaps while failing closed on breaks and unanchored opens`() {
    val open = Instant.parse("2026-12-30T14:30:00Z")
    val winterComputed = open.plusSeconds(24 * 3600).toEpochMilli()

    // 1. META Dec 30: isolated missing minute 26 -> all 14/14 indicators READY with carried-forward session VWAP.
    val metaBars =
      (0..227)
        .filter { it != 26 }
        .map { winterBar(open, "META", it, 700.0 + it * 0.02) }
    val metaV4 = assertNotNull(calculateV4(metaBars, winterComputed).feature)
    val metaStatuses = statusMap(metaV4.material.values)
    assertEquals(14, metaStatuses.count { it.value == TechnicalReadiness.READY })
    assertEquals(true, metaV4.material.openAnchored)
    assertEquals(1, metaV4.material.maxGap)
    assertEquals(true, metaV4.material.vwapCarried)
    assertEquals(true, metaV4.material.barTraded)
    assertEquals(227, metaV4.material.inputCount)
    assertEquals(201, metaV4.material.suffixCount)
    val expectedMetaVwap =
      metaBars.sumOf { requireNotNull(it.vwap) * it.volume } / metaBars.sumOf { it.volume }
    assertEquals(technicalMicros(expectedMetaVwap), metaV4.material.values.vwapSessionPriceMicros.value)
    assertArchivedTechnicalFeatureValid(metaV4, "META", metaV4.computedAtMs + 100)

    // 2. QQQ Dec 30: 7 isolated 1m gaps -> session VWAP & weighted close stay READY (13/14 READY; rv60 GAP).
    val qqqGaps = setOf(23, 112, 116, 148, 169, 214, 219)
    val qqqBars =
      (0..210)
        .filter { it !in qqqGaps }
        .map { winterBar(open, "QQQ", it, 668.0 + it * 0.02) }
    val qqqV4 = assertNotNull(calculateV4(qqqBars, winterComputed).feature)
    val qqqStatuses = statusMap(qqqV4.material.values)
    assertEquals(TechnicalReadiness.READY, qqqStatuses["vwapSessionPriceMicros"])
    assertEquals(TechnicalReadiness.READY, qqqStatuses["weightedCloseSessionPriceMicros"])
    assertEquals(TechnicalReadiness.GAP, qqqStatuses["realizedVolatility60ReturnsPpm"])
    assertEquals(true, qqqV4.material.vwapCarried)
    assertArchivedTechnicalFeatureValid(qqqV4, "QQQ", qqqV4.computedAtMs + 100)

    // 3. Zero-volume current bar carries forward cumulative session VWAP with currentMinuteTraded=false.
    val zeroCurrentBars =
      (0..4).map { idx ->
        if (idx == 4) {
          bar(idx).copy(volume = 0.0, vwap = null, tradeCount = 0)
        } else {
          bar(idx, 100.0 + idx)
        }
      }
    val zeroCurrentV4 = assertNotNull(calculateV4(zeroCurrentBars).feature)
    val tradedBars = zeroCurrentBars.take(4)
    val expectedCarriedVwap = tradedBars.sumOf { requireNotNull(it.vwap) * it.volume } / tradedBars.sumOf { it.volume }
    assertEquals(TechnicalReadiness.READY, zeroCurrentV4.material.values.vwapSessionPriceMicros.status)
    assertEquals(technicalMicros(expectedCarriedVwap), zeroCurrentV4.material.values.vwapSessionPriceMicros.value)
    assertEquals(false, zeroCurrentV4.material.barTraded)
    assertEquals(true, zeroCurrentV4.material.vwapCarried)
    assertArchivedTechnicalFeatureValid(zeroCurrentV4, "AAPL", zeroCurrentV4.computedAtMs + 100)

    // 4. All-zero-volume session stays ZERO_VOLUME with vwapCarried=false.
    val allZeroV4 = assertNotNull(calculateV4((0..4).map { bar(it).copy(volume = 0.0, vwap = null, tradeCount = 0) }).feature)
    assertEquals(TechnicalReadiness.ZERO_VOLUME, allZeroV4.material.values.vwapSessionPriceMicros.status)
    assertEquals(false, allZeroV4.material.barTraded)
    assertEquals(false, allZeroV4.material.vwapCarried)
    assertArchivedTechnicalFeatureValid(allZeroV4, "AAPL", allZeroV4.computedAtMs + 100)

    // 5. Unanchored opening (missing minute 0) MUST fail closed to GAP.
    val unanchoredBars = (1..60).map { winterBar(open, "META", it, 700.0 + it * 0.02) }
    val unanchoredV4 = assertNotNull(calculateV4(unanchoredBars, winterComputed).feature)
    assertEquals(false, unanchoredV4.material.openAnchored)
    assertEquals(0, unanchoredV4.material.maxGap)
    assertEquals(TechnicalReadiness.GAP, unanchoredV4.material.values.vwapSessionPriceMicros.status)
    assertEquals(TechnicalReadiness.GAP, unanchoredV4.material.values.weightedCloseSessionPriceMicros.status)
    assertEquals(false, unanchoredV4.material.vwapCarried)
    assertArchivedTechnicalFeatureValid(unanchoredV4, "META", unanchoredV4.computedAtMs + 100)

    // 6. Continuity break (>= 2 consecutive missing minutes) MUST fail closed to GAP.
    val brokenBars = (0..60).filter { it !in setOf(10, 11) }.map { winterBar(open, "META", it, 700.0 + it * 0.02) }
    val brokenV4 = assertNotNull(calculateV4(brokenBars, winterComputed).feature)
    assertEquals(true, brokenV4.material.openAnchored)
    assertEquals(2, brokenV4.material.maxGap)
    assertEquals(TechnicalReadiness.GAP, brokenV4.material.values.vwapSessionPriceMicros.status)
    assertEquals(TechnicalReadiness.GAP, brokenV4.material.values.weightedCloseSessionPriceMicros.status)
    assertEquals(false, brokenV4.material.vwapCarried)
    assertArchivedTechnicalFeatureValid(brokenV4, "META", brokenV4.computedAtMs + 100)

    // 7. Excess isolated gaps (> 30 missing minutes) MUST fail closed to GAP.
    val excessGapIndices = (1..31).map { it * 2 }.toSet()
    val excessGapBars = (0..100).filter { it !in excessGapIndices }.map { winterBar(open, "META", it, 700.0 + it * 0.02) }
    val excessGapV4 = assertNotNull(calculateV4(excessGapBars, winterComputed).feature)
    assertEquals(true, excessGapV4.material.openAnchored)
    assertEquals(1, excessGapV4.material.maxGap)
    assertEquals(TechnicalReadiness.GAP, excessGapV4.material.values.vwapSessionPriceMicros.status)
    assertEquals(false, excessGapV4.material.vwapCarried)
    assertArchivedTechnicalFeatureValid(excessGapV4, "META", excessGapV4.computedAtMs + 100)
  }

  @Test fun `archive validates v4 provenance and rejects v4 forgeries and cross-version mixing`() {
    val singleV4 = assertNotNull(calculateV4(listOf(bar(0))).feature)
    assertArchivedTechnicalFeatureValid(singleV4, "AAPL", singleV4.computedAtMs + 100)

    val gappedV4 = assertNotNull(calculateV4((0..60).filter { it != 5 }.map { bar(it) }).feature)
    assertArchivedTechnicalFeatureValid(gappedV4, "AAPL", gappedV4.computedAtMs + 100)

    fun rehash(
      feature: TechnicalMarketFeature,
      material: TechnicalMarketFeatureMaterial,
    ) = feature.copy(
      material = material,
      featureId = featureHash(archiveJson.encodeToJsonElement(TechnicalMarketFeatureMaterial.serializer(), material)),
    )

    fun record(feature: TechnicalMarketFeature) =
      ArchiveKafkaRecord(
        "torghut.technical-features.v1",
        0,
        10L,
        archiveJson.encodeToString(TechnicalMarketFeature.serializer(), feature),
      )

    val invalidV4 =
      listOf(
        // Single-input digest forgery
        rehash(singleV4, singleV4.material.copy(inputsDigest = "0".repeat(64))),
        // Single-input revision sum forgery
        rehash(singleV4, singleV4.material.copy(inputRevisionSum = "0:0:0")),
        // Revision sum format forgery
        rehash(gappedV4, gappedV4.material.copy(inputRevisionSum = "12345")),
        // Revision sum below minimum possible ingestion sum
        rehash(gappedV4, gappedV4.material.copy(inputRevisionSum = "1:0:0")),
        // More than 1 input in v4 inputs array
        rehash(gappedV4, gappedV4.material.copy(inputs = listOf(computeMarketFeatureInput(bar(0)), gappedV4.material.inputs.single()))),
        // Algebraic violation: complete session claiming openAnchored=false
        rehash(singleV4, singleV4.material.copy(openAnchored = false)),
        // Algebraic violation: gapped anchored session claiming maxGap=0
        rehash(gappedV4, gappedV4.material.copy(maxGap = 0)),
        // Forged vwapCarried=false on carried-forward gapped session
        rehash(gappedV4, gappedV4.material.copy(vwapCarried = false)),
        // Forged READY session VWAP on unanchored opening
        rehash(gappedV4, gappedV4.material.copy(openAnchored = false, maxGap = 0)),
        // Forged READY session VWAP on 2-minute continuity break
        rehash(gappedV4, gappedV4.material.copy(inputCount = 59, maxGap = 2)),
        // Forged ZERO_VOLUME when barTraded=true
        rehash(
          singleV4,
          singleV4.material.copy(
            values = singleV4.material.values.copy(vwapSessionPriceMicros = TechnicalFeatureValue(TechnicalReadiness.ZERO_VOLUME)),
          ),
        ),
        // Cross-version hash swap
        rehash(gappedV4, gappedV4.material.copy(definitionHash = technicalFeatureDefinitionHash())),
      )
    invalidV4.forEach { forged ->
      assertFailsWith<IllegalArgumentException> {
        decodeArchivedTechnicalFeature(record(forged), technicalRoute("AAPL"), gappedV4.computedAtMs + 100)
      }
    }

    // Legacy v3 record with injected v4 field must be rejected by archive.
    val v3Feature = assertNotNull(calculate((0..4).map { bar(it) }).feature)
    val v3WithV4Field =
      rehash(
        v3Feature,
        v3Feature.material.copy(inputCount = 5),
      )
    assertFailsWith<IllegalArgumentException> {
      decodeArchivedTechnicalFeature(record(v3WithV4Field), technicalRoute("AAPL"), v3Feature.computedAtMs + 100)
    }

    // Flink operator emits v4 when configured and preserves late-bar repair & savepoint restore.
    val v4Harness =
      KeyedOneInputStreamOperatorTestHarness(
        KeyedProcessOperator(TechnicalMarketFeatureFunction("a".repeat(40), TechnicalFeatureSchemaVersion.V4)),
        KeySelector<IntradayBarRecord, String> { rollingFeatureKey(it) },
        Types.STRING,
      )
    v4Harness.use { h ->
      h.open()
      val series = (0..15).map { bar(it, 100.0 + it * 0.1) }
      series.filterIndexed { idx, _ -> idx != 3 }.forEach { recordBar ->
        h.setProcessingTime(recordBar.ingestionTime.toEpochMilli() + 50)
        h.processElement(StreamRecord(recordBar))
      }
      val beforeRepair = h.extractOutputValues().last()
      assertEquals(TECHNICAL_FEATURE_DEFINITION_V4, beforeRepair.material.definitionId)
      assertEquals(15, beforeRepair.material.inputCount)
      assertEquals(true, beforeRepair.material.vwapCarried)
      assertEquals(TechnicalReadiness.READY, beforeRepair.material.values.vwapSessionPriceMicros.status)

      val lateBar3 = series[3].copy(ingestionTime = series.last().ingestionTime.plusSeconds(5), sourceOffset = 999L)
      h.setProcessingTime(lateBar3.ingestionTime.toEpochMilli() + 50)
      h.processElement(StreamRecord(lateBar3))
      val afterRepair = h.extractOutputValues().last()
      assertEquals(16, afterRepair.material.inputCount)
      assertEquals(false, afterRepair.material.vwapCarried)
      assertNotEquals(beforeRepair.material.inputsDigest, afterRepair.material.inputsDigest)
      assertArchivedTechnicalFeatureValid(afterRepair, "AAPL", afterRepair.computedAtMs + 100)
    }
  }
}
