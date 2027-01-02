package ai.proompteng.dorvud.ta.flink

import ai.proompteng.dorvud.platform.Envelope
import ai.proompteng.dorvud.ta.stream.MicroBarPayload
import ai.proompteng.dorvud.ta.stream.TradePayload
import org.apache.flink.api.common.eventtime.TimestampAssignerSupplier
import org.apache.flink.api.common.eventtime.WatermarkGeneratorSupplier
import org.apache.flink.api.common.eventtime.WatermarkOutput
import org.apache.flink.api.common.eventtime.WatermarkStrategy
import org.apache.flink.api.common.functions.OpenContext
import org.apache.flink.api.common.state.ValueState
import org.apache.flink.api.common.state.ValueStateDescriptor
import org.apache.flink.api.common.typeinfo.Types
import org.apache.flink.api.java.functions.KeySelector
import org.apache.flink.metrics.MetricGroup
import org.apache.flink.metrics.groups.UnregisteredMetricsGroup
import org.apache.flink.runtime.checkpoint.CheckpointOptions
import org.apache.flink.runtime.state.memory.MemCheckpointStreamFactory
import org.apache.flink.streaming.api.functions.KeyedProcessFunction
import org.apache.flink.streaming.api.operators.KeyedProcessOperator
import org.apache.flink.streaming.api.operators.OperatorSnapshotFinalizer
import org.apache.flink.streaming.api.watermark.Watermark
import org.apache.flink.streaming.runtime.streamrecord.StreamRecord
import org.apache.flink.streaming.util.KeyedOneInputStreamOperatorTestHarness
import org.apache.flink.util.Collector
import org.apache.flink.util.clock.RelativeClock
import org.apache.flink.util.clock.SystemClock
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.ObjectInputStream
import java.io.ObjectOutputStream
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class EventTimeMicrobarsTest {
  private val start = Instant.parse("2026-09-11T13:30:00Z")

  private fun trade(
    millis: Long,
    price: Double,
    offset: Long,
    symbol: String = "AAPL",
    partition: Int = 0,
    source: String = "ws",
  ) = RecordedTrade(
    Envelope(
      ingestTs = start.plusSeconds(3),
      eventTs = start.plusMillis(millis),
      feed = "iex",
      channel = "trades",
      symbol = symbol,
      seq = offset,
      payload = TradePayload(price, 1.0, start.plusMillis(millis)),
      source = source,
    ),
    "trades",
    partition,
    offset,
  )

  private fun harness(interruptible: Boolean = true) =
    KeyedOneInputStreamOperatorTestHarness(
      if (interruptible) MicrobarOperator() else KeyedProcessOperator(MicrobarProcessFunction()),
      KeySelector<RecordedTrade, String> { it.envelope.symbol },
      Types.STRING,
    )

  @Test fun `buckets finalize only on watermark and open close follow event time`() {
    harness().use { h ->
      h.open()
      h.processElement(StreamRecord(trade(800, 103.0, 1)))
      h.processElement(StreamRecord(trade(1200, 105.0, 2)))
      h.processElement(StreamRecord(trade(100, 100.0, 3)))
      h.processElement(StreamRecord(trade(100, 100.0, 3)))
      assertTrue(h.extractOutputValues().isEmpty())
      h.processWatermark(Watermark(start.plusSeconds(1).toEpochMilli()))
      val first: Envelope<MicroBarPayload> = h.extractOutputValues().single()
      assertEquals(100.0, first.payload.o)
      assertEquals(103.0, first.payload.c)
      assertEquals(2.0, first.payload.v)
      assertEquals(101.5, first.payload.vwap)
      assertEquals(2, first.version)
      h.processElement(StreamRecord(trade(500, 999.0, 4)))
      assertEquals(1, h.getSideOutput(MicrobarProcessFunction.lateTradeOutput).size)
      h.processWatermark(Watermark(start.plusSeconds(2).toEpochMilli()))
      assertEquals(listOf(100.0, 105.0), h.extractOutputValues().map { it.payload.o })
    }
  }

  @Test fun `checkpoint restores all open buckets and deduplication before finalization`() {
    val snapshot =
      harness(interruptible = false).use { h ->
        h.open()
        h.processElement(StreamRecord(trade(100, 100.0, 1)))
        h.processElement(StreamRecord(trade(1200, 105.0, 2)))
        val saved = h.snapshot(1, start.toEpochMilli())
        h.processElement(StreamRecord(trade(500, 102.0, 3)))
        h.processWatermark(Watermark(start.plusSeconds(2).toEpochMilli()))
        assertEquals(listOf(2.0, 1.0), h.extractOutputValues().map { it.payload.v })
        saved
      }
    harness().use { h ->
      h.initializeState(snapshot)
      h.open()
      h.processElement(StreamRecord(trade(100, 100.0, 1)))
      h.processWatermark(Watermark(start.plusSeconds(2).toEpochMilli()))
      assertEquals(listOf(1.0, 1.0), h.extractOutputValues().map { it.payload.v })
      assertEquals(listOf(1L, 2L), h.extractOutputValues().map { it.seq })
    }
  }

  @Test fun `equal price distinct records count while conflicting coordinates fail`() {
    val original = trade(100, 100.0, 1)
    val bucket = EventTimeTradeBucket().add(original).add(trade(100, 100.0, 2))
    assertEquals(2L, bucket.payload().count)
    assertFailsWith<IllegalArgumentException> { bucket.add(trade(100, 102.0, 1)) }
  }

  @Test fun `latest REST failover trades preserve event-time ordering and deduplicate against continuous and duplicate samples`() {
    harness().use { h ->
      h.open()
      // Failover-only window: out-of-order rest_latest trades plus a duplicate sample at a different Kafka offset.
      h.processElement(StreamRecord(trade(700, 104.0, 10, source = "rest_latest")))
      h.processElement(StreamRecord(trade(200, 101.0, 11, source = "latest_rest")))
      h.processElement(StreamRecord(trade(200, 101.0, 12, source = "rest_latest")))

      // Mixed failover + continuous window: duplicate rest_latest matching ws is dropped, distinct failover trade survives.
      h.processElement(StreamRecord(trade(1_100, 105.0, 20, source = "rest_latest")))
      h.processElement(StreamRecord(trade(1_500, 106.0, 21, source = "ws")))
      h.processElement(StreamRecord(trade(1_500, 106.0, 22, source = "rest_latest")))

      h.processWatermark(Watermark(start.plusSeconds(2).toEpochMilli()))
      val bars: List<Envelope<MicroBarPayload>> = h.extractOutputValues()
      assertEquals(2, bars.size)

      val failoverOnly = bars[0].payload
      assertEquals(101.0, failoverOnly.o)
      assertEquals(104.0, failoverOnly.c)
      assertEquals(2L, failoverOnly.count)
      assertEquals(2.0, failoverOnly.v)
      assertEquals(102.5, failoverOnly.vwap)

      val mixed = bars[1].payload
      assertEquals(105.0, mixed.o)
      assertEquals(106.0, mixed.c)
      assertEquals(2L, mixed.count)
      assertEquals(2.0, mixed.v)
      assertEquals(105.5, mixed.vwap)
    }
  }

  @Test fun `pending heap checkpoint isolates continued trade processing before serialization`() {
    val snapshot =
      harness().use { h ->
        h.open()
        h.processElement(StreamRecord(trade(100, 100.0, 1)))
        h.prepareSnapshotPreBarrier(1)
        val pending =
          h.operator.snapshotState(
            1,
            start.toEpochMilli(),
            CheckpointOptions.forCheckpointWithDefaultLocation(),
            MemCheckpointStreamFactory(1024 * 1024),
          )
        assertFalse(pending.keyedStateManagedFuture.isDone)
        h.processElement(StreamRecord(trade(500, 102.0, 2)))
        h.processElement(StreamRecord(trade(100, 100.0, 1)))
        val saved = OperatorSnapshotFinalizer.create(pending).jobManagerOwnedState
        h.processWatermark(Watermark(start.plusSeconds(1).toEpochMilli()))
        assertEquals(
          2L,
          h
            .extractOutputValues()
            .single()
            .payload.count,
        )
        saved
      }
    harness().use { h ->
      h.initializeState(snapshot)
      h.open()
      h.processElement(StreamRecord(trade(100, 100.0, 1)))
      h.processWatermark(Watermark(start.plusSeconds(1).toEpochMilli()))
      val restored = h.extractOutputValues().single().payload
      assertEquals(1L, restored.count)
      assertEquals(100.0, restored.c)
    }
  }

  @Test fun `restores bucket bytes from the deployed v2 serializer`() {
    val serializer =
      org.apache.flink.api.java.typeutils.runtime.kryo.KryoSerializer(
        EventTimeTradeBucket::class.java,
        org.apache.flink.api.common.serialization
          .SerializerConfigImpl(),
      )
    // Captured with the unmodified serializer at 254dadd248e1b3b45d01fe90379f38ec587f5561.
    val encoded = checkNotNull(javaClass.getResourceAsStream("/microbar-bucket-v2.base64")).bufferedReader().use { it.readText().trim() }
    val bucket =
      serializer.deserialize(
        org.apache.flink.core.memory
          .DataInputDeserializer(
            java.util.Base64
              .getDecoder()
              .decode(encoded),
          ),
      )
    bucket.add(trade(800, 103.0, 1))
    bucket.add(trade(500, 101.0, 3))
    assertEquals(3L, bucket.payload().count)
    assertEquals(100.0, bucket.payload().o)
    assertEquals(103.0, bucket.payload().c)
    assertFailsWith<IllegalArgumentException> { bucket.add(trade(800, 104.0, 1)) }
  }

  @Test fun `large buckets preserve distinct source records and redelivery`() {
    val count = 20_000
    val started = System.nanoTime()
    var bucket = EventTimeTradeBucket()
    for (index in 0 until count) bucket = bucket.add(trade(index % 1000L, 100.0, index.toLong()))
    for (index in 0 until count) bucket = bucket.add(trade(index % 1000L, 100.0, index.toLong()))
    val payload = bucket.payload()
    assertEquals(count.toLong(), payload.count)
    assertEquals(count.toDouble(), payload.v)
    assertEquals(100.0, payload.vwap)
    println("Microbar bucket $count inserts and redeliveries: ${(System.nanoTime() - started) / 1_000_000} ms")
  }

  @Test fun `legacy savepoint retains sequence and retires unprovable unfinished aggregate`() {
    val legacy =
      object : KeyedProcessFunction<String, RecordedTrade, Envelope<MicroBarPayload>>() {
        private lateinit var bucket: ValueState<BucketState>
        private lateinit var sequence: ValueState<Long>

        override fun open(openContext: OpenContext) {
          bucket = runtimeContext.getState(ValueStateDescriptor("bucket", BucketState::class.java))
          sequence = runtimeContext.getState(ValueStateDescriptor("seq", Long::class.java))
        }

        override fun processElement(
          value: RecordedTrade,
          ctx: Context,
          out: Collector<Envelope<MicroBarPayload>>,
        ) {
          val end = (value.envelope.payload.t.epochSecond + 1) * 1000
          bucket.update(BucketState.fromTrade(end - 1000, end, value.envelope.payload))
          sequence.update(7)
          ctx.timerService().registerEventTimeTimer(end)
        }
      }
    val snapshot =
      KeyedOneInputStreamOperatorTestHarness(
        KeyedProcessOperator(legacy),
        KeySelector<RecordedTrade, String> { it.envelope.symbol },
        Types.STRING,
      ).use { h ->
        h.open()
        h.processElement(StreamRecord(trade(100, 100.0, 1)))
        h.snapshot(1, start.toEpochMilli())
      }
    harness().use { h ->
      h.initializeState(snapshot)
      h.open()
      h.processElement(StreamRecord(trade(1200, 105.0, 2)))
      h.processWatermark(Watermark(start.plusSeconds(2).toEpochMilli()))
      assertEquals(listOf(105.0), h.extractOutputValues().map { it.payload.o })
      assertEquals(8L, h.extractOutputValues().single().seq)
    }
  }

  @Test fun `savepoint restore quarantines already finalized backfill trades while conserving open and gap windows`() {
    val initialPublishTime = start.plusSeconds(3)
    val replayTime = start.plusSeconds(15_938)
    val snapshot =
      harness().use { h ->
        h.open()
        h.setProcessingTime(initialPublishTime.toEpochMilli())
        h.processElement(StreamRecord(trade(100, 100.0, 1, symbol = "NVDA")))
        h.processElement(StreamRecord(trade(1_100, 101.0, 2, symbol = "NVDA")))
        h.processWatermark(Watermark(start.plusSeconds(2).toEpochMilli()))
        val initial: List<Envelope<MicroBarPayload>> = h.extractOutputValues()
        assertEquals(listOf(1L, 2L), initial.map { it.seq })
        assertEquals(listOf(initialPublishTime, initialPublishTime), initial.map { it.ingestTs })
        h.processElement(StreamRecord(trade(2_500, 102.0, 10, symbol = "NVDA")))
        h.snapshot(1, initialPublishTime.toEpochMilli())
      }
    harness().use { h ->
      h.initializeState(snapshot)
      h.open()
      h.setProcessingTime(replayTime.toEpochMilli())
      val identicalReplay = trade(100, 100.0, 1, symbol = "NVDA")
      val backfillFirst = trade(200, 99.0, 20, symbol = "NVDA", source = "rest")
      val backfillSecond = trade(1_200, 98.0, 21, symbol = "NVDA", source = "rest")
      h.processElement(StreamRecord(identicalReplay))
      h.processElement(StreamRecord(backfillFirst))
      h.processElement(StreamRecord(backfillSecond))
      h.processElement(StreamRecord(trade(2_500, 102.0, 10, symbol = "NVDA")))
      h.processElement(StreamRecord(trade(2_100, 101.0, 11, symbol = "NVDA")))
      h.processElement(StreamRecord(trade(3_200, 104.0, 12, symbol = "NVDA")))
      h.processElement(StreamRecord(trade(500, 200.0, 1, symbol = "AAPL")))
      h.processWatermark(Watermark(start.plusSeconds(4).toEpochMilli()))
      val lateOffsets =
        h
          .getSideOutput(MicrobarProcessFunction.lateTradeOutput)
          .map { it.value.offset }
      assertEquals(listOf(1L, 20L, 21L), lateOffsets)
      val emitted: List<Envelope<MicroBarPayload>> = h.extractOutputValues()
      val nvda = emitted.filter { it.symbol == "NVDA" }
      assertEquals(listOf(start.plusSeconds(3), start.plusSeconds(4)), nvda.map { it.eventTs })
      assertEquals(listOf(3L, 4L), nvda.map { it.seq })
      assertEquals(101.0, nvda[0].payload.o)
      assertEquals(102.0, nvda[0].payload.c)
      assertEquals(2L, nvda[0].payload.count)
      assertEquals(2.0, nvda[0].payload.v)
      assertEquals(104.0, nvda[1].payload.o)
      assertEquals(1L, nvda[1].payload.count)
      val aapl = emitted.filter { it.symbol == "AAPL" }
      assertEquals(listOf(start.plusSeconds(1)), aapl.map { it.eventTs })
      assertEquals(listOf(1L), aapl.map { it.seq })
    }
  }

  @Test fun `partitioned trade watermark generator conserves lagging partition trades and unblocks on partition idleness`() {
    var now = 0L
    val output = RecordingWatermarkOutput()
    val generator =
      PartitionedTradeWatermarkGenerator(
        maxOutOfOrderMs = 2_000L,
        idleTimeoutMs = 30_000L,
        nowMillis = { now },
      )
    val fast = trade(60_000, 100.0, 1, partition = 0)
    val lagging = trade(10_000, 100.0, 2, partition = 1)
    generator.onEvent(fast, fast.envelope.eventTs.toEpochMilli(), output)
    generator.onEvent(lagging, lagging.envelope.eventTs.toEpochMilli(), output)
    generator.onPeriodicEmit(output)
    assertEquals(listOf(start.plusMillis(10_000 - 2_000 - 1).toEpochMilli()), output.watermarks)
    assertEquals(0, output.idleCalls)

    now = 5_000L
    val laggingCatchup = trade(20_000, 100.0, 3, partition = 1)
    generator.onEvent(laggingCatchup, laggingCatchup.envelope.eventTs.toEpochMilli(), output)
    generator.onPeriodicEmit(output)
    assertEquals(start.plusMillis(20_000 - 2_000 - 1).toEpochMilli(), output.watermarks.last())

    now = 35_000L
    val fastKeepalive = trade(60_000, 100.0, 4, partition = 0)
    generator.onEvent(fastKeepalive, fastKeepalive.envelope.eventTs.toEpochMilli(), output)
    generator.onPeriodicEmit(output)
    assertEquals(start.plusMillis(60_000 - 2_000 - 1).toEpochMilli(), output.watermarks.last())
    assertEquals(0, output.idleCalls)

    now = 65_000L
    generator.onPeriodicEmit(output)
    assertEquals(1, output.idleCalls)
    generator.onPeriodicEmit(output)
    assertEquals(1, output.idleCalls)

    now = 66_000L
    val resumed = trade(65_000, 100.0, 5, partition = 0)
    generator.onEvent(resumed, resumed.envelope.eventTs.toEpochMilli(), output)
    generator.onPeriodicEmit(output)
    assertEquals(1, output.activeCalls)
    assertEquals(start.plusMillis(65_000 - 2_000 - 1).toEpochMilli(), output.watermarks.last())
  }

  @Test fun `partitioned trade watermark generator ignores already closed historical trades on idle sibling partitions`() {
    var now = 0L
    val output = RecordingWatermarkOutput()
    val generator =
      PartitionedTradeWatermarkGenerator(
        maxOutOfOrderMs = 2_000L,
        idleTimeoutMs = 30_000L,
        nowMillis = { now },
      )
    val initial = trade(60_000, 100.0, 1, partition = 0)
    generator.onEvent(initial, initial.envelope.eventTs.toEpochMilli(), output)
    generator.onPeriodicEmit(output)
    assertEquals(start.plusMillis(60_000 - 2_000 - 1).toEpochMilli(), output.watermarks.last())

    now = 1_000L
    val staleOne = trade(5_000, 100.0, 2, partition = 1, source = "rest")
    val staleTwo = trade(10_000, 100.0, 3, partition = 1, source = "rest")
    generator.onEvent(staleOne, staleOne.envelope.eventTs.toEpochMilli(), output)
    generator.onEvent(staleTwo, staleTwo.envelope.eventTs.toEpochMilli(), output)
    val advanced = trade(65_000, 100.0, 4, partition = 0)
    generator.onEvent(advanced, advanced.envelope.eventTs.toEpochMilli(), output)
    generator.onPeriodicEmit(output)
    assertEquals(start.plusMillis(65_000 - 2_000 - 1).toEpochMilli(), output.watermarks.last())

    now = 2_000L
    val liveSibling = trade(66_000, 100.0, 5, partition = 1)
    val livePrimary = trade(80_000, 100.0, 6, partition = 0)
    generator.onEvent(liveSibling, liveSibling.envelope.eventTs.toEpochMilli(), output)
    generator.onEvent(livePrimary, livePrimary.envelope.eventTs.toEpochMilli(), output)
    generator.onPeriodicEmit(output)
    assertEquals(start.plusMillis(66_000 - 2_000 - 1).toEpochMilli(), output.watermarks.last())
  }

  @Test fun `empty trade watermark subtask marks idle after idle timeout`() {
    var now = 0L
    val output = RecordingWatermarkOutput()
    val generator =
      PartitionedTradeWatermarkGenerator(
        maxOutOfOrderMs = 2_000L,
        idleTimeoutMs = 30_000L,
        nowMillis = { now },
      )
    generator.onPeriodicEmit(output)
    assertEquals(0, output.idleCalls)
    now = 29_999L
    generator.onPeriodicEmit(output)
    assertEquals(0, output.idleCalls)
    now = 30_000L
    generator.onPeriodicEmit(output)
    assertEquals(1, output.idleCalls)
    now = 31_000L
    generator.onPeriodicEmit(output)
    assertEquals(1, output.idleCalls)
  }

  @Test fun `trade watermark strategy is java serializable`() {
    val strategy = tradeWatermarkStrategy(2_000L, 30_000L)
    val bytes = ByteArrayOutputStream()
    ObjectOutputStream(bytes).use { it.writeObject(strategy) }
    @Suppress("UNCHECKED_CAST")
    val restored =
      ObjectInputStream(ByteArrayInputStream(bytes.toByteArray())).use {
        it.readObject() as WatermarkStrategy<RecordedTrade>
      }
    val context =
      object : WatermarkGeneratorSupplier.Context, TimestampAssignerSupplier.Context {
        override fun getMetricGroup(): MetricGroup = UnregisteredMetricsGroup()

        override fun getInputActivityClock(): RelativeClock = SystemClock.getInstance()
      }
    assertNotNull(restored.createTimestampAssigner(context))
    assertNotNull(restored.createWatermarkGenerator(context))

    var activityNowMs = 0L
    val pausableClock =
      object : RelativeClock {
        override fun relativeTimeMillis(): Long = activityNowMs

        override fun relativeTimeNanos(): Long = activityNowMs * 1_000_000L
      }
    val pausableContext =
      object : WatermarkGeneratorSupplier.Context {
        override fun getMetricGroup(): MetricGroup = UnregisteredMetricsGroup()

        override fun getInputActivityClock(): RelativeClock = pausableClock
      }
    val output = RecordingWatermarkOutput()
    val generator = restored.createWatermarkGenerator(pausableContext)
    generator.onPeriodicEmit(output)
    assertEquals(0, output.idleCalls)
    activityNowMs = 29_999L
    generator.onPeriodicEmit(output)
    assertEquals(0, output.idleCalls)
    activityNowMs = 30_000L
    generator.onPeriodicEmit(output)
    assertEquals(1, output.idleCalls)
  }

  private class RecordingWatermarkOutput : WatermarkOutput {
    val watermarks = mutableListOf<Long>()
    var idleCalls = 0
    var activeCalls = 0

    override fun emitWatermark(watermark: org.apache.flink.api.common.eventtime.Watermark) {
      watermarks.add(watermark.timestamp)
    }

    override fun markIdle() {
      idleCalls += 1
    }

    override fun markActive() {
      activeCalls += 1
    }
  }
}
