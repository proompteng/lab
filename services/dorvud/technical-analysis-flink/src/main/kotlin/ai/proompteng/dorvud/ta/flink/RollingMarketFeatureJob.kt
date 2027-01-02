package ai.proompteng.dorvud.ta.flink

import org.apache.flink.api.common.eventtime.WatermarkStrategy
import org.apache.flink.api.common.functions.OpenContext
import org.apache.flink.api.common.state.ValueState
import org.apache.flink.api.common.state.ValueStateDescriptor
import org.apache.flink.api.common.typeinfo.TypeInformation
import org.apache.flink.connector.base.DeliveryGuarantee
import org.apache.flink.connector.kafka.sink.KafkaRecordSerializationSchema
import org.apache.flink.connector.kafka.sink.KafkaSink
import org.apache.flink.connector.kafka.source.KafkaSource
import org.apache.flink.connector.kafka.source.enumerator.initializer.OffsetsInitializer
import org.apache.flink.metrics.Counter
import org.apache.flink.streaming.api.datastream.DataStream
import org.apache.flink.streaming.api.environment.StreamExecutionEnvironment
import org.apache.flink.streaming.api.functions.KeyedProcessFunction
import org.apache.flink.streaming.api.graph.StreamGraph
import org.apache.flink.util.Collector
import org.apache.kafka.clients.producer.ProducerRecord
import org.slf4j.LoggerFactory
import java.io.Serializable

internal enum class FeatureRestoreTopology { TA_ONLY, ROLLING_FEATURES }

internal data class RollingMarketFeatureConfig(
  val topic: String,
  val barsTopic: String,
  val universe: ArchiveUniverse,
  val producerRevision: String,
  val technicalTopic: String? = null,
  val restoreTopology: FeatureRestoreTopology = FeatureRestoreTopology.TA_ONLY,
  val technicalFeatureSchemaVersion: TechnicalFeatureSchemaVersion = TechnicalFeatureSchemaVersion.V3,
) : Serializable {
  companion object {
    fun fromEnv(env: Map<String, String> = System.getenv()): RollingMarketFeatureConfig? {
      val technical = env["TA_TECHNICAL_FEATURES_TOPIC"]?.trim()?.takeIf { it.isNotEmpty() }
      val topic =
        env["TA_MARKET_FEATURES_TOPIC"]?.trim()?.takeIf { it.isNotEmpty() } ?: run {
          require(technical == null) { "technical features require the market feature branch" }
          return null
        }

      fun required(key: String) =
        requireNotNull(
          env[key]?.trim()?.takeIf {
            it.isNotEmpty()
          },
        ) { "$key must be set when market features are enabled" }
      val symbols = required("ARCHIVE_CORE_UNIVERSE_SYMBOLS").split(',')
      require(
        symbols.isNotEmpty() && symbols == symbols.distinct().sorted() &&
          symbols.all {
            it.matches(Regex("[A-Z][A-Z0-9.]{0,9}"))
          },
      ) { "feature universe must be canonical" }
      val symbolHash = required("ARCHIVE_CORE_UNIVERSE_SYMBOL_HASH")
      require(symbolHash == canonicalSymbolHash(symbols)) { "feature universe hash mismatch" }
      require(required("ARCHIVE_CORE_FEED") == "iex") { "market features currently require IEX" }
      val barsTopic = required("ARCHIVE_CORE_BARS_TOPIC")
      require(technical == null || (technical != topic && technical != barsTopic)) { "technical topic must be distinct" }
      require(topic != barsTopic) { "feature output must differ from its input" }
      return RollingMarketFeatureConfig(
        topic,
        barsTopic,
        ArchiveUniverse(required("ARCHIVE_CORE_UNIVERSE_ID"), symbolHash, symbols.toSet()),
        required("TORGHUT_TA_COMMIT"),
        technical,
        if (technical == null) FeatureRestoreTopology.TA_ONLY else FeatureRestoreTopology.valueOf(required("TA_FEATURE_RESTORE_TOPOLOGY")),
        parseTechnicalFeatureSchemaVersion(env[TECHNICAL_FEATURE_SCHEMA_VERSION_ENV]),
      )
    }
  }
}

internal fun rollingMarketFeatureSink(
  ta: FlinkTaConfig,
  topic: String,
): KafkaSink<RollingMarketFeature> {
  val sink =
    KafkaSink
      .builder<RollingMarketFeature>()
      .setBootstrapServers(ta.bootstrapServers)
      .setDeliveryGuarantee(DeliveryGuarantee.AT_LEAST_ONCE)
      .setRecordSerializer(RollingMarketFeatureSerializer(topic))
  sink.setKafkaSecurity(ta)
  return sink.build()
}

internal fun configureRollingMarketFeatures(
  env: StreamExecutionEnvironment,
  ta: FlinkTaConfig,
  config: RollingMarketFeatureConfig,
): StreamGraph? {
  val bars = marketFeatureBars(env, ta, config, technical = false)
  bars
    .keyBy(::rollingFeatureKey)
    .process(RollingMarketFeatureFunction(config.producerRevision))
    .name("rolling-market-features")
    .uid("rolling-market-features-v1")
    .sinkTo(rollingMarketFeatureSink(ta, config.topic))
    .name("market-features-kafka")
    .uid("market-features-kafka-v1")
  return config.technicalTopic?.let { topic ->
    val previous = env.getStreamGraph(false)
    configureTechnicalMarketFeatures(
      marketFeatureBars(env, ta, config, technical = true),
      ta,
      topic,
      config.producerRevision,
      config.technicalFeatureSchemaVersion,
    )
    previous
  }
}

private fun marketFeatureBars(
  env: StreamExecutionEnvironment,
  ta: FlinkTaConfig,
  config: RollingMarketFeatureConfig,
  technical: Boolean,
): DataStream<IntradayBarRecord> {
  val family = if (technical) "technical-feature" else "market-feature"
  val source =
    KafkaSource
      .builder<ArchiveKafkaRecord>()
      .setBootstrapServers(ta.bootstrapServers)
      .setTopics(config.barsTopic)
      .setGroupId("${ta.groupId}-${family}s-v1")
      .setClientIdPrefix("${ta.clientId}-${family}s-v1")
      .setDeserializer(ArchiveKafkaRecordDeserializer())
      .setStartingOffsets(OffsetsInitializer.earliest())
      .setProperty("enable.auto.commit", "false")
      .setProperty("isolation.level", "read_committed")
  applyKafkaSecurity(source, ta)
  return env
    .fromSource(source.build(), WatermarkStrategy.noWatermarks(), "$family-bars-source")
    .uid("$family-bars-source-v1")
    .flatMap(ParseArchiveBar(mapOf(config.barsTopic to ArchiveRoute("iex", config.universe))))
    .returns(TypeInformation.of(IntradayBarRecord::class.java))
    .filter { it.marketSession == executableIexSession(it.eventTime) && it.final }
}

internal class RollingMarketFeatureFunction(
  private val producerRevision: String,
) : KeyedProcessFunction<String, IntradayBarRecord, RollingMarketFeature>() {
  private lateinit var state: ValueState<RollingFeatureState>
  private lateinit var emitted: Counter
  private lateinit var rejected: Counter

  @Transient
  private var inputMemo: MarketFeatureInputMemo? = null

  internal fun inputMemoForTest(): MarketFeatureInputMemo? = inputMemo

  override fun open(openContext: OpenContext) {
    state = runtimeContext.getState(ValueStateDescriptor("rolling-market-feature-state-v1", RollingFeatureState::class.java))
    emitted = runtimeContext.metricGroup.counter("market_features_emitted_total")
    rejected = runtimeContext.metricGroup.counter("market_features_rejected_total")
    inputMemo = MarketFeatureInputMemo(ROLLING_INPUT_MEMO_MAX_ENTRIES)
  }

  override fun processElement(
    value: IntradayBarRecord,
    ctx: Context,
    out: Collector<RollingMarketFeature>,
  ) {
    val transition =
      processRollingFeature(
        state.value() ?: RollingFeatureState(),
        value,
        ctx.timerService().currentProcessingTime(),
        producerRevision,
        inputMemo,
      )
    if (transition.rejection != null) {
      rejected.inc()
      LoggerFactory.getLogger("rolling-market-features").warn(
        "Rejected rolling input topic={} partition={} offset={} reason={}",
        value.sourceTopic,
        value.sourcePartition,
        value.sourceOffset,
        transition.rejection.replace(Regex("[\\r\\n]"), " ").take(240),
      )
    }
    state.update(transition.state)
    transition.feature?.let {
      out.collect(it)
      emitted.inc()
    }
  }
}

internal class RollingMarketFeatureSerializer(
  private val topic: String,
) : KafkaRecordSerializationSchema<RollingMarketFeature> {
  override fun serialize(
    element: RollingMarketFeature,
    context: KafkaRecordSerializationSchema.KafkaSinkContext,
    timestamp: Long?,
  ): ProducerRecord<ByteArray, ByteArray> {
    val key = with(element.material) { "$provider|$feed|$delayClass|$universeId|$universeSymbolHash|$symbol" }
    return ProducerRecord(
      topic,
      null,
      element.computedAtMs,
      key.toByteArray(Charsets.UTF_8),
      marketFeatureJson.encodeToString(RollingMarketFeature.serializer(), element).toByteArray(Charsets.UTF_8),
    )
  }
}
