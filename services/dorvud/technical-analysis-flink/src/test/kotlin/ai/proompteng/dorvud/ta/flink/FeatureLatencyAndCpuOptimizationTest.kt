package ai.proompteng.dorvud.ta.flink

import ai.proompteng.dorvud.ta.producer.AvroSerde
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.apache.flink.api.common.serialization.SerializerConfigImpl
import org.apache.flink.api.common.typeinfo.Types
import org.apache.flink.api.java.functions.KeySelector
import org.apache.flink.api.java.typeutils.runtime.kryo.KryoSerializer
import org.apache.flink.configuration.Configuration
import org.apache.flink.configuration.ExecutionOptions
import org.apache.flink.connector.base.DeliveryGuarantee
import org.apache.flink.connector.kafka.sink.KafkaSink
import org.apache.flink.core.memory.DataInputDeserializer
import org.apache.flink.core.memory.DataOutputSerializer
import org.apache.flink.streaming.api.environment.StreamExecutionEnvironment
import org.apache.flink.streaming.api.operators.KeyedProcessOperator
import org.apache.flink.streaming.runtime.streamrecord.StreamRecord
import org.apache.flink.streaming.util.KeyedOneInputStreamOperatorTestHarness
import org.apache.kafka.clients.producer.ProducerConfig
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.ObjectInputStream
import java.io.ObjectOutputStream
import java.lang.reflect.Modifier
import java.security.MessageDigest
import java.time.Duration
import java.time.Instant
import java.util.Properties
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class FeatureLatencyAndCpuOptimizationTest {
  private val start = Instant.parse("2026-09-11T13:30:00Z")
  private val revision = "a".repeat(40)

  private fun referenceFeatureHash(element: JsonElement): String {
    fun canonical(value: JsonElement): String =
      when (value) {
        is JsonObject ->
          value.keys.sorted().joinToString(",", "{", "}") { key -> "${JsonPrimitive(key)}:${canonical(value.getValue(key))}" }
        is JsonArray -> value.joinToString(",", "[", "]", transform = ::canonical)
        else -> value.toString()
      }
    return MessageDigest
      .getInstance("SHA-256")
      .digest(canonical(element).toByteArray(Charsets.UTF_8))
      .joinToString("") { "%02x".format(it) }
  }

  private fun referenceFeatureNanos(value: Instant): String =
    (value.epochSecond.toBigInteger() * 1_000_000_000L.toBigInteger() + value.nano.toBigInteger()).toString()

  private fun referenceDoubleBits(value: Double): String =
    java.lang.Long
      .toUnsignedString(value.toRawBits(), 16)
      .padStart(16, '0')

  private fun referenceBarContentHash(bar: IntradayBarRecord): String =
    referenceFeatureHash(
      JsonArray(
        listOf(
          bar.provider,
          bar.universeId,
          bar.universeSymbolHash,
          bar.feed,
          bar.marketSession,
          bar.delayClass,
          bar.symbol,
          referenceFeatureNanos(bar.eventTime),
          referenceFeatureNanos(bar.ingestionTime),
          bar.channel,
          bar.final.toString(),
          bar.schemaVersion.toString(),
          referenceDoubleBits(bar.open),
          referenceDoubleBits(bar.high),
          referenceDoubleBits(bar.low),
          referenceDoubleBits(bar.close),
          referenceDoubleBits(bar.volume),
          bar.vwap?.let(::referenceDoubleBits) ?: "null",
          bar.tradeCount?.toString() ?: "null",
        ).map(::JsonPrimitive),
      ),
    )

  private fun kafkaProducerConfig(sink: KafkaSink<*>): Properties {
    val method = KafkaSink::class.java.getDeclaredMethod("getKafkaProducerConfig")
    method.isAccessible = true
    return method.invoke(sink) as Properties
  }

  private fun bar(
    index: Int,
    symbol: String = "AAPL",
    partition: Int = 0,
    offset: Long = index.toLong(),
    sessionStart: Instant = start,
    marketSession: String = "regular",
    vwap: Double? = 100.5 + index,
    tradeCount: Long? = 2L,
  ): IntradayBarRecord =
    IntradayBarRecord(
      provider = "alpaca",
      universeId = "test-equity-v1",
      universeSymbolHash = canonicalSymbolHash(listOf(symbol)),
      feed = "iex",
      channel = "bars",
      marketSession = marketSession,
      delayClass = "real_time_exchange_only",
      symbol = symbol,
      eventTime = sessionStart.plusSeconds(index * 60L),
      ingestionTime = sessionStart.plusSeconds((index + 1) * 60L + 1),
      sourceTopic = "torghut.bars.1m.v1",
      sourcePartition = partition,
      sourceOffset = offset,
      final = true,
      open = 100.0 + index,
      high = 102.0 + index,
      low = 99.0 + index,
      close = 101.0 + index,
      volume = 10.25,
      vwap = vwap,
      tradeCount = tradeCount,
      schemaVersion = 1,
    )

  @Test
  fun `all torghut-ta Kafka sinks disable producer linger delay`() {
    val serde = AvroSerde()
    val config =
      FlinkTaConfig.fromEnv().copy(
        bootstrapServers = "localhost:9092",
        statusTopic = "torghut.ta.status.v1",
        securityProtocol = "PLAINTEXT",
        saslMechanism = null,
        saslUsername = null,
        saslPassword = null,
      )
    val sinks =
      listOf(
        "microbars" to microBarSink(config, serde),
        "signals" to signalSink(config, serde),
        "status" to statusSink(config, serde),
        "rolling-features" to rollingMarketFeatureSink(config, "torghut.market-features.v1"),
        "technical-features" to technicalMarketFeatureSink(config, "torghut.technical-features.v1"),
        "crypto-features" to cryptoMarketFeatureSink(config, "bayn.market-data.crypto.features.v1"),
      )
    for ((name, sink) in sinks) {
      val props = kafkaProducerConfig(sink)
      assertEquals("0", props.getProperty(ProducerConfig.LINGER_MS_CONFIG), "$name sink must set linger.ms=0")
      assertEquals("true", props.getProperty("enable.idempotence"), "$name sink must keep idempotence enabled")
      assertEquals("all", props.getProperty("acks"), "$name sink must keep acks=all")
    }
  }

  @Test
  fun `configureEnvironment defaults low buffer timeout, respects Flink config, and keeps savepoint IDs stable`() {
    val baseConfig =
      FlinkTaConfig.fromEnv().copy(
        quotesTopic = "torghut.quotes.v1",
        bars1mTopic = "torghut.bars.1m.v1",
        statusTopic = "torghut.ta.status.v1",
        deliveryGuarantee = DeliveryGuarantee.AT_LEAST_ONCE,
        parallelism = 8,
        clickhouseUrl = "jdbc:clickhouse://localhost:8123/torghut",
        securityProtocol = "PLAINTEXT",
        bufferTimeoutMs = null,
      )

    val unsetEnv = StreamExecutionEnvironment.getExecutionEnvironment(Configuration())
    configureEnvironment(unsetEnv, baseConfig)
    assertEquals(DEFAULT_TA_BUFFER_TIMEOUT_MS, unsetEnv.bufferTimeout)

    val configuredFlinkEnv =
      StreamExecutionEnvironment.getExecutionEnvironment(
        Configuration().apply { set(ExecutionOptions.BUFFER_TIMEOUT, Duration.ofMillis(12)) },
      )
    configureEnvironment(configuredFlinkEnv, baseConfig)
    assertEquals(12L, configuredFlinkEnv.bufferTimeout)

    val overriddenEnv =
      StreamExecutionEnvironment.getExecutionEnvironment(
        Configuration().apply { set(ExecutionOptions.BUFFER_TIMEOUT, Duration.ofMillis(12)) },
      )
    configureEnvironment(overriddenEnv, baseConfig.copy(bufferTimeoutMs = 2L))
    assertEquals(2L, overriddenEnv.bufferTimeout)
    assertEquals(0L, normalizeBufferTimeoutMs(-5L))

    val symbols = setOf("AAPL", "SPY")
    val features =
      RollingMarketFeatureConfig(
        "torghut.market-features.v1",
        "torghut.bars.1m.v1",
        ArchiveUniverse("test-equity-v1", canonicalSymbolHash(symbols.toList()), symbols),
        revision,
        technicalTopic = "torghut.technical-features.v1",
        restoreTopology = FeatureRestoreTopology.ROLLING_FEATURES,
      )
    val defaultTimeoutEnv = StreamExecutionEnvironment.getExecutionEnvironment(Configuration())
    defaultTimeoutEnv.parallelism = baseConfig.parallelism
    val lowTimeoutEnv = StreamExecutionEnvironment.getExecutionEnvironment(Configuration())
    configureEnvironment(lowTimeoutEnv, baseConfig)

    val defaultIds =
      configureTechnicalAnalysisJob(defaultTimeoutEnv, baseConfig, features)
        .jobGraph
        .vertices
        .flatMap { it.operatorIDs }
        .map { (it.userDefinedOperatorID?.orElse(it.generatedOperatorID) ?: it.generatedOperatorID).toHexString() }
        .toSet()
    val lowTimeoutIds =
      configureTechnicalAnalysisJob(lowTimeoutEnv, baseConfig, features)
        .jobGraph
        .vertices
        .flatMap { it.operatorIDs }
        .map { (it.userDefinedOperatorID?.orElse(it.generatedOperatorID) ?: it.generatedOperatorID).toHexString() }
        .toSet()
    assertEquals(defaultIds, lowTimeoutIds)

    val manifest = File("../../../argocd/applications/torghut/ta/flinkdeployment.yaml")
    assertTrue(manifest.exists(), "expected torghut-ta FlinkDeployment manifest")
    assertTrue(manifest.readText().contains("""execution.buffer-timeout: "5ms""""))
  }

  @Test
  fun `featureNanos matches BigInteger reference across regular, negative, boundary, and extreme timestamps`() {
    val timestamps =
      listOf(
        Instant.EPOCH,
        Instant.ofEpochSecond(0, 1),
        Instant.ofEpochSecond(0, 999_999_999),
        Instant.ofEpochSecond(1, 0),
        Instant.ofEpochSecond(-1, 0),
        Instant.ofEpochSecond(-1, 1),
        Instant.ofEpochSecond(-1, 500_000_000),
        Instant.ofEpochSecond(-1, 999_999_999),
        Instant.parse("2026-09-11T13:30:00Z"),
        Instant.parse("2026-09-11T13:30:00.123456789Z"),
        Instant.ofEpochSecond(9_223_372_035L, 0),
        Instant.ofEpochSecond(9_223_372_035L, 999_999_999),
        Instant.ofEpochSecond(9_223_372_036L, 0),
        Instant.ofEpochSecond(9_223_372_036L, 854_775_807),
        Instant.ofEpochSecond(9_223_372_036L, 854_775_808),
        Instant.ofEpochSecond(9_223_372_036L, 999_999_999),
        Instant.ofEpochSecond(-9_223_372_036L, 0),
        Instant.ofEpochSecond(-9_223_372_036L, 999_999_999),
        Instant.ofEpochSecond(-9_223_372_037L, 0),
        Instant.ofEpochSecond(-9_223_372_037L, 145_224_191),
        Instant.ofEpochSecond(-9_223_372_037L, 145_224_192),
        Instant.ofEpochSecond(-9_223_372_037L, 999_999_999),
        Instant.MIN,
        Instant.MAX,
      )
    for (instant in timestamps) {
      assertEquals(referenceFeatureNanos(instant), featureNanos(instant), "featureNanos mismatch for $instant")
    }
  }

  @Test
  fun `featureHash, featureBarContentHash, definition hashes, and serializers match byte-for-byte`() {
    val trickyJson =
      JsonObject(
        mapOf(
          "z_last" to JsonPrimitive("plain"),
          "a_first" to
            JsonObject(
              mapOf(
                "quote\"key\\slash" to JsonPrimitive("line1\nline2\t\r\b\u0000\u000c\u001f\"\\"),
                "unicode_ключ" to JsonPrimitive("café 🚀 日本語"),
                "empty" to JsonObject(emptyMap()),
                "single" to JsonObject(mapOf("only" to JsonPrimitive(true))),
              ),
            ),
          "arr" to
            JsonArray(
              listOf(
                JsonNull,
                JsonPrimitive(false),
                JsonPrimitive(0),
                JsonPrimitive(-42),
                JsonPrimitive(9_007_199_254_740_991L),
                JsonPrimitive(123.456),
                JsonArray(emptyList()),
              ),
            ),
        ),
      )
    assertEquals(referenceFeatureHash(trickyJson), featureHash(trickyJson))
    assertEquals(referenceFeatureHash(JsonObject(emptyMap())), featureHash(JsonObject(emptyMap())))
    assertEquals(referenceFeatureHash(JsonArray(emptyList())), featureHash(JsonArray(emptyList())))

    val testBars =
      listOf(
        bar(0),
        bar(1, vwap = null, tradeCount = null),
        bar(2).copy(
          final = false,
          open = -0.0,
          high = Double.MIN_VALUE,
          low = 0.0,
          close = 12345.678901234,
          volume = 0.0,
          provider = "alpaca\"quoted\\test\n",
          channel = "updated\tBars",
        ),
      )
    for (record in testBars) {
      assertEquals(referenceBarContentHash(record), featureBarContentHash(record))
      assertEquals(featureBarContentHash(record), computeMarketFeatureInput(record).contentHash)
    }

    assertEquals(ROLLING_FEATURE_DEFINITION_HASH, rollingFeatureDefinitionHash())
    assertEquals(TECHNICAL_FEATURE_DEFINITION_HASH, technicalFeatureDefinitionHash())
    assertEquals(TECHNICAL_FEATURE_DEFINITION_HASH_V2, technicalFeatureDefinitionHashV2())
    assertEquals(CRYPTO_FEATURE_DEFINITION_HASH, cryptoFeatureDefinitionHash())
    assertEquals(64, ROLLING_FEATURE_DEFINITION_HASH.length)
    assertEquals(64, TECHNICAL_FEATURE_DEFINITION_HASH.length)
    assertEquals(64, TECHNICAL_FEATURE_DEFINITION_HASH_V2.length)
    assertEquals(64, CRYPTO_FEATURE_DEFINITION_HASH.length)

    val referenceJson = Json { encodeDefaults = true }
    val rollingFeature =
      assertNotNull(
        advanceRollingFeature(RollingFeatureState(), bar(0), start.plusSeconds(62).toEpochMilli(), revision).feature,
      )
    val rollingRecord =
      RollingMarketFeatureSerializer("torghut.market-features.v1").serialize(rollingFeature, dummyKafkaSinkContext(), null)
    assertEquals(
      referenceJson.encodeToString(RollingMarketFeature.serializer(), rollingFeature),
      rollingRecord.value().decodeToString(),
    )
    assertEquals(rollingFeatureKey(bar(0)), rollingRecord.key().decodeToString())

    val technicalFeature =
      assertNotNull(
        advanceTechnicalFeature(TechnicalFeatureState(), bar(0), start.plusSeconds(62).toEpochMilli(), revision).feature,
      )
    val technicalRecord =
      TechnicalMarketFeatureSerializer("torghut.technical-features.v1").serialize(technicalFeature, dummyKafkaSinkContext(), null)
    assertEquals(
      referenceJson.encodeToString(TechnicalMarketFeature.serializer(), technicalFeature),
      technicalRecord.value().decodeToString(),
    )
    assertEquals(rollingFeatureKey(bar(0)), technicalRecord.key().decodeToString())
  }

  @Test
  fun `rolling operator memo hits retained bars, bounds window entries, rejects conflicts, and survives checkpoint restore`() {
    val function = RollingMarketFeatureFunction(revision)
    assertTrue(Modifier.isTransient(RollingMarketFeatureFunction::class.java.getDeclaredField("inputMemo").modifiers))
    val roundTripped = javaRoundTrip(function)
    assertNull(roundTripped.inputMemoForTest())

    val bars = (0..44).map { bar(it) }
    var expectedState = RollingFeatureState()
    val expectedFeatures = mutableListOf<RollingMarketFeature>()
    val harness =
      KeyedOneInputStreamOperatorTestHarness(
        KeyedProcessOperator(function),
        KeySelector<IntradayBarRecord, String> { rollingFeatureKey(it) },
        Types.STRING,
      )
    val snapshot =
      harness.use { h ->
        h.open()
        val memo = assertNotNull(function.inputMemoForTest())
        for (record in bars) {
          val processingMs = record.ingestionTime.toEpochMilli() + 50
          h.setProcessingTime(processingMs)
          h.processElement(StreamRecord(record))
          val expected = advanceRollingFeature(expectedState, record, processingMs, revision)
          expectedState = expected.state
          expected.feature?.let(expectedFeatures::add)
        }
        assertEquals(expectedFeatures, h.extractOutputValues())
        // First 30 bars produce 0+1+...+29 = 435 hits; next 15 bars hit 29 retained bars each = 435 -> 870 hits.
        assertEquals(870L, memo.hits)
        assertEquals(0L, memo.misses)
        assertEquals(FEATURE_LOOKBACK_MINUTES, memo.size)

        // Duplicate redelivery hits memo and emits nothing.
        val countBeforeDup = h.extractOutputValues().size
        h.processElement(StreamRecord(bars.last()))
        assertEquals(countBeforeDup, h.extractOutputValues().size)
        assertEquals(871L, memo.hits)

        // Conflicting immutable coordinate must STILL be rejected despite memoized duplicate.
        h.processElement(StreamRecord(bars.last().copy(high = 999.0)))
        assertEquals(countBeforeDup, h.extractOutputValues().size)
        assertEquals(FEATURE_LOOKBACK_MINUTES, memo.size)

        h.snapshot(1, bars.last().ingestionTime.toEpochMilli() + 100)
      }

    // Restore into a fresh operator (empty @Transient memo), verify seamless warm-up and rollover clearing.
    val restoredFunction = RollingMarketFeatureFunction(revision)
    KeyedOneInputStreamOperatorTestHarness(
      KeyedProcessOperator(restoredFunction),
      KeySelector<IntradayBarRecord, String> { rollingFeatureKey(it) },
      Types.STRING,
    ).use { h ->
      h.initializeState(snapshot)
      h.open()
      val memo = assertNotNull(restoredFunction.inputMemoForTest())
      assertEquals(0, memo.size)

      val bar45 = bar(45)
      val t45 = bar45.ingestionTime.toEpochMilli() + 50
      h.setProcessingTime(t45)
      h.processElement(StreamRecord(bar45))
      val expected45 = advanceRollingFeature(expectedState, bar45, t45, revision)
      expectedState = expected45.state
      assertEquals(expected45.feature, h.extractOutputValues().last())
      assertEquals(FEATURE_LOOKBACK_MINUTES, memo.size)
      assertEquals(29L, memo.misses)

      val bar46 = bar(46)
      val t46 = bar46.ingestionTime.toEpochMilli() + 50
      h.setProcessingTime(t46)
      h.processElement(StreamRecord(bar46))
      val expected46 = advanceRollingFeature(expectedState, bar46, t46, revision)
      assertEquals(expected46.feature, h.extractOutputValues().last())
      assertEquals(29L, memo.hits)

      // Next-day session rollover clears memo cleanly.
      val tomorrow = bar(0, sessionStart = start.plusSeconds(86_400), offset = 500L)
      h.setProcessingTime(tomorrow.ingestionTime.toEpochMilli() + 50)
      h.processElement(StreamRecord(tomorrow))
      assertEquals(1, memo.size)
    }
  }

  @Test
  fun `technical operator memo hits retained bars, handles segment rollover and shared synthetic coords, and respects LRU bound`() {
    val function = TechnicalMarketFeatureFunction(revision)
    assertTrue(Modifier.isTransient(TechnicalMarketFeatureFunction::class.java.getDeclaredField("inputMemo").modifiers))
    val roundTripped = javaRoundTrip(function)
    assertNull(roundTripped.inputMemoForTest())

    val preBar =
      bar(
        0,
        sessionStart = Instant.parse("2026-09-11T12:00:00Z"),
        marketSession = "pre",
        offset = 10_000L,
      )
    val bars = (0..64).map { bar(it) }
    var expectedState = TechnicalFeatureState()
    val expectedFeatures = mutableListOf<TechnicalMarketFeature>()

    KeyedOneInputStreamOperatorTestHarness(
      KeyedProcessOperator(function),
      KeySelector<IntradayBarRecord, String> { rollingFeatureKey(it) },
      Types.STRING,
    ).use { h ->
      h.open()
      val memo = assertNotNull(function.inputMemoForTest())

      val tPre = preBar.ingestionTime.toEpochMilli() + 50
      h.setProcessingTime(tPre)
      h.processElement(StreamRecord(preBar))
      expectedState =
        advanceTechnicalFeature(expectedState, preBar, tPre, revision).also { it.feature?.let(expectedFeatures::add) }.state
      assertEquals(1, memo.size)

      for (record in bars) {
        val processingMs = record.ingestionTime.toEpochMilli() + 50
        h.setProcessingTime(processingMs)
        h.processElement(StreamRecord(record))
        val expected = advanceTechnicalFeature(expectedState, record, processingMs, revision)
        expectedState = expected.state
        expected.feature?.let(expectedFeatures::add)
      }
      assertEquals(expectedFeatures, h.extractOutputValues())
      // Pre-market bar evicted on regular rollover; 65 regular bars produce 0+1+...+64 = 2080 hits.
      assertEquals(2080L, memo.hits)
      assertEquals(0L, memo.misses)
      assertEquals(65, memo.size)

      // Conflicting immutable technical input must still fail.
      val countBeforeConflict = h.extractOutputValues().size
      h.processElement(StreamRecord(bars.last().copy(high = 999.0)))
      assertEquals(countBeforeConflict, h.extractOutputValues().size)

      // Next-day session rollover clears memo cleanly.
      val tomorrow = bar(0, sessionStart = start.plusSeconds(86_400), offset = 20_000L)
      h.setProcessingTime(tomorrow.ingestionTime.toEpochMilli() + 50)
      h.processElement(StreamRecord(tomorrow))
      assertEquals(1, memo.size)
    }

    // Synthetic multi-symbol test reusing identical (topic, partition=0, offset=0..4) cannot cross-contaminate.
    val multiFn = TechnicalMarketFeatureFunction(revision)
    KeyedOneInputStreamOperatorTestHarness(
      KeyedProcessOperator(multiFn),
      KeySelector<IntradayBarRecord, String> { rollingFeatureKey(it) },
      Types.STRING,
    ).use { h ->
      h.open()
      var aaplState = TechnicalFeatureState()
      var spyState = TechnicalFeatureState()
      for (index in 0..4) {
        val aaplBar = bar(index, symbol = "AAPL", partition = 0, offset = index.toLong())
        val spyBar = bar(index, symbol = "SPY", partition = 0, offset = index.toLong()).copy(close = 500.0 + index, high = 502.0 + index)
        val t = aaplBar.ingestionTime.toEpochMilli() + 50
        h.setProcessingTime(t)
        h.processElement(StreamRecord(aaplBar))
        h.processElement(StreamRecord(spyBar))
        aaplState = advanceTechnicalFeature(aaplState, aaplBar, t, revision).state
        spyState = advanceTechnicalFeature(spyState, spyBar, t, revision).state
      }
      val emittedBySymbol = h.extractOutputValues().groupBy { it.material.symbol }
      val expectedAaplBar4 =
        advanceTechnicalFeature(
          TechnicalFeatureState(),
          bar(4, symbol = "AAPL", partition = 0, offset = 4L),
          bar(4).ingestionTime.toEpochMilli() + 50,
          revision,
        )
      val expectedAaplInput =
        assertNotNull(expectedAaplBar4.feature)
          .material
          .inputs
          .last()
      val actualAaplInput =
        emittedBySymbol
          .getValue("AAPL")
          .last()
          .material
          .inputs
          .last()
      assertEquals(expectedAaplInput, actualAaplInput)
      assertEquals(aaplState.lastFeatureId, emittedBySymbol.getValue("AAPL").last().featureId)
      assertEquals(spyState.lastFeatureId, emittedBySymbol.getValue("SPY").last().featureId)
    }

    // LRU cap bounds total entries.
    val bounded = MarketFeatureInputMemo(maxEntries = 4)
    bounded.onSession("2026-09-11")
    for (index in 0..9) {
      val record = bar(index)
      bounded.put(record, rollingFeatureKey(record), "2026-09-11", computeMarketFeatureInput(record))
    }
    assertEquals(4, bounded.size)
    assertNull(bounded.lookup(bar(0), rollingFeatureKey(bar(0))))
    assertNotNull(bounded.lookup(bar(9), rollingFeatureKey(bar(9))))
    assertFailsWith<IllegalArgumentException> { MarketFeatureInputMemo(0) }
  }

  @Test
  fun `Kryo state classes remain schema-unchanged and round-trip cleanly`() {
    assertEquals(listOf("sessionDate", "bars", "lastFeatureId"), RollingFeatureState::class.java.declaredFields.map { it.name })
    assertEquals(listOf("sessionDate", "bars", "lastFeatureId"), TechnicalFeatureState::class.java.declaredFields.map { it.name })
    assertEquals(
      listOf("bars", "seed", "historyPrefixHash", "lastFeatureId"),
      CryptoFeatureState::class.java.declaredFields.map { it.name },
    )

    val rollingState = advanceRollingFeature(RollingFeatureState(), bar(0), start.plusSeconds(62).toEpochMilli(), revision).state
    assertEquals(rollingState, kryoRoundTrip(RollingFeatureState::class.java, rollingState))

    val technicalState = advanceTechnicalFeature(TechnicalFeatureState(), bar(0), start.plusSeconds(62).toEpochMilli(), revision).state
    assertEquals(technicalState, kryoRoundTrip(TechnicalFeatureState::class.java, technicalState))

    val cryptoBar = CryptoFeatureTestData.bar(0)
    val cryptoState =
      advanceCryptoFeature(CryptoFeatureState(), cryptoBar, CryptoFeatureTestData.computed, CryptoFeatureTestData.revision).state
    assertEquals(cryptoState, kryoRoundTrip(CryptoFeatureState::class.java, cryptoState))

    val rawBar = bar(0)
    assertEquals(rawBar, kryoRoundTrip(IntradayBarRecord::class.java, rawBar))
  }

  private fun <T : Any> kryoRoundTrip(
    clazz: Class<T>,
    value: T,
  ): T {
    val serializer = KryoSerializer(clazz, SerializerConfigImpl())
    val output = DataOutputSerializer(4096)
    serializer.serialize(value, output)
    return serializer.deserialize(DataInputDeserializer(output.copyOfBuffer))
  }

  @Suppress("UNCHECKED_CAST")
  private fun <T : Any> javaRoundTrip(target: T): T {
    val output = ByteArrayOutputStream()
    ObjectOutputStream(output).use { it.writeObject(target) }
    val bytes = output.toByteArray()
    assertTrue(bytes.isNotEmpty())
    return ObjectInputStream(bytes.inputStream()).use { it.readObject() as T }
  }

  private fun dummyKafkaSinkContext() =
    object : org.apache.flink.connector.kafka.sink.KafkaRecordSerializationSchema.KafkaSinkContext {
      override fun getParallelInstanceId(): Int = 0

      override fun getNumberOfParallelInstances(): Int = 1

      override fun getPartitionsForTopic(topic: String): IntArray = intArrayOf(0)
    }
}
