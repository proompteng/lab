package ai.proompteng.dorvud.ta.flink

import ai.proompteng.dorvud.platform.Envelope
import ai.proompteng.dorvud.ta.stream.MicroBarPayload
import ai.proompteng.dorvud.ta.stream.QuotePayload
import ai.proompteng.dorvud.ta.stream.TaSignalsPayload
import ai.proompteng.dorvud.ta.stream.TradePayload
import org.apache.flink.api.common.functions.OpenContext
import org.apache.flink.api.common.state.ListStateDescriptor
import org.apache.flink.api.common.state.MapState
import org.apache.flink.api.common.state.MapStateDescriptor
import org.apache.flink.api.common.state.ValueState
import org.apache.flink.api.common.state.ValueStateDescriptor
import org.apache.flink.api.common.typeinfo.Types
import org.apache.flink.api.java.functions.KeySelector
import org.apache.flink.metrics.Counter
import org.apache.flink.metrics.groups.OperatorMetricGroup
import org.apache.flink.runtime.metrics.util.InterceptingOperatorMetricGroup
import org.apache.flink.streaming.api.functions.co.KeyedCoProcessFunction
import org.apache.flink.streaming.api.operators.StreamFlatMap
import org.apache.flink.streaming.api.operators.co.KeyedCoProcessOperator
import org.apache.flink.streaming.api.watermark.Watermark
import org.apache.flink.streaming.runtime.streamrecord.StreamRecord
import org.apache.flink.streaming.util.KeyedOneInputStreamOperatorTestHarness
import org.apache.flink.streaming.util.KeyedTwoInputStreamOperatorTestHarness
import org.apache.flink.streaming.util.OneInputStreamOperatorTestHarness
import org.apache.flink.util.Collector
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.ObjectInputStream
import java.io.ObjectOutputStream
import java.time.Duration
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class OneSecondSignalCausalityTest {
  private val dec29Open = Instant.parse("2026-12-29T13:38:36Z")
  private val dec29RthStart = Instant.parse("2026-12-29T14:30:01Z")
  private val dec30Open = Instant.parse("2026-12-30T14:30:01Z")

  private fun oneSecondBar(
    time: Instant,
    price: Double,
    volume: Double = 100.0,
    count: Long = 1L,
    seq: Long,
    ingestTs: Instant = time.plusSeconds(3),
    symbol: String = "NVDA",
  ): Envelope<MicroBarPayload> =
    Envelope(
      ingestTs = ingestTs,
      eventTs = time,
      feed = "ta",
      channel = "microbars",
      symbol = symbol,
      seq = seq,
      payload = MicroBarPayload(price, price, price, price, volume, price, count, time),
      isFinal = true,
      source = "ta",
      version = 2,
    )

  private fun harness(metricGroup: InterceptingOperatorMetricGroup = InterceptingOperatorMetricGroup()) =
    KeyedTwoInputStreamOperatorTestHarness(
      object : KeyedCoProcessOperator<String, Envelope<MicroBarPayload>, Envelope<QuotePayload>, Envelope<TaSignalsPayload>>(
        TaSignalsFunction(FlinkTaConfig.fromEnv(), Duration.ofSeconds(1), SignalBarTimestampAnchor.END, false),
      ) {
        override fun getMetricGroup(): OperatorMetricGroup = metricGroup
      },
      KeySelector<Envelope<MicroBarPayload>, String> { it.symbol },
      KeySelector<Envelope<QuotePayload>, String> { it.symbol },
      Types.STRING,
    )

  private fun lateDroppedCount(metricGroup: InterceptingOperatorMetricGroup): Long =
    (metricGroup.get("signal_late_bars_dropped_total") as? Counter)?.count ?: 0L

  @Test
  fun `past one-second cuts cannot be rewritten by late conflicting microbar replays`() {
    val liveBars = mutableListOf<Envelope<MicroBarPayload>>()
    var seq = 1_851_394L
    liveBars += oneSecondBar(dec29Open, 142.07, volume = 100.0, count = 3L, seq = seq++)
    val boundaryTs = Instant.parse("2026-12-29T13:38:46Z")
    liveBars += oneSecondBar(boundaryTs, 142.07, volume = 100.0, count = 2L, seq = seq++)
    liveBars += oneSecondBar(Instant.parse("2026-12-29T14:00:32Z"), 141.96, volume = 233.0, count = 3L, seq = seq++)
    for (i in 0 until 40) {
      liveBars += oneSecondBar(dec29RthStart.plusSeconds(i.toLong()), 141.78 - i * 0.01, volume = 120.0, count = 2L, seq = seq++)
    }
    liveBars += oneSecondBar(Instant.parse("2026-12-29T18:50:00Z"), 139.67, volume = 50.0, count = 1L, seq = seq++)

    val liveNewBar = oneSecondBar(Instant.parse("2026-12-29T18:55:39Z"), 139.65, volume = 80.0, count = 1L, seq = seq++)

    val oraclePayload =
      harness().use { oracle ->
        oracle.open()
        for (bar in liveBars) {
          oracle.setProcessingTime(bar.eventTs.plusSeconds(3).toEpochMilli())
          oracle.processElement1(StreamRecord(bar))
        }
        oracle.setProcessingTime(liveNewBar.eventTs.plusSeconds(3).toEpochMilli())
        oracle.processElement1(StreamRecord(liveNewBar))
        oracle.extractOutputValues().last().payload
      }

    val snapshot =
      harness().use { h ->
        h.open()
        for (bar in liveBars) {
          h.setProcessingTime(bar.eventTs.plusSeconds(3).toEpochMilli())
          h.processElement1(StreamRecord(bar))
        }
        assertEquals(liveBars.size, h.extractOutputValues().size)
        h.snapshot(1, Instant.parse("2026-12-29T18:55:00Z").toEpochMilli())
      }

    val metrics = InterceptingOperatorMetricGroup()
    harness(metrics).use { restored ->
      restored.initializeState(snapshot)
      restored.open()
      val replayTime = Instant.parse("2026-12-29T18:55:38.842Z")
      restored.setProcessingTime(replayTime.toEpochMilli())

      var replaySeq = 1_885_388L
      restored.processElement1(
        StreamRecord(
          oneSecondBar(
            time = boundaryTs,
            price = 142.07,
            volume = 50.0,
            count = 1L,
            seq = replaySeq++,
            ingestTs = replayTime,
          ),
        ),
      )
      for (bar in liveBars.drop(2)) {
        restored.processElement1(StreamRecord(bar.copy(seq = replaySeq++, ingestTs = replayTime)))
      }

      assertEquals(0, restored.extractOutputValues().size, "replayed past 1s bars must not re-emit")
      assertEquals(0, restored.numProcessingTimeTimers(), "1s path must never schedule rebuild timers")
      assertTrue(lateDroppedCount(metrics) > 0L, "late conflicting 1s bars must increment drop metric")

      val newBarEmitTime = liveNewBar.eventTs.plusSeconds(3)
      restored.setProcessingTime(newBarEmitTime.toEpochMilli())
      restored.processElement1(StreamRecord(liveNewBar))

      val emitted = restored.extractOutputValues()
      assertEquals(1, emitted.size)
      assertEquals(liveNewBar.eventTs, emitted.single().eventTs)
      assertEquals(newBarEmitTime, emitted.single().ingestTs)
      assertEquals(oraclePayload, emitted.single().payload)
    }
  }

  @Test
  fun `burst of late conflicting one-second bars interleaved with new live microbars stays timely`() {
    val seedBars =
      (0 until 2_000).map { i ->
        oneSecondBar(dec29RthStart.plusSeconds(i.toLong()), 140.0 + (i % 10) * 0.01, volume = 100.0, seq = i.toLong())
      }
    val newLiveBars =
      (2_000 until 2_020).map { i ->
        oneSecondBar(dec29RthStart.plusSeconds(i.toLong()), 141.0 + (i - 2_000) * 0.02, volume = 150.0, seq = i.toLong())
      }
    val oracleOutputs =
      harness().use { oracle ->
        oracle.open()
        for (bar in seedBars + newLiveBars) {
          oracle.setProcessingTime(bar.eventTs.plusSeconds(2).toEpochMilli())
          oracle.processElement1(StreamRecord(bar))
        }
        oracle.extractOutputValues().takeLast(newLiveBars.size).map { it.payload }
      }

    val metrics = InterceptingOperatorMetricGroup()
    harness(metrics).use { h ->
      h.open()
      for (bar in seedBars) {
        h.setProcessingTime(bar.eventTs.plusSeconds(2).toEpochMilli())
        h.processElement1(StreamRecord(bar))
      }
      assertEquals(seedBars.size, h.extractOutputValues().size)
      val baselineCount = h.extractOutputValues().size

      val lateStart = dec29RthStart.plusSeconds(2_000)
      var lateSeq = 10_000L
      for (i in 0 until 20) {
        // Interleave multiple late conflicting historical bars before each live bar.
        repeat(if (i < 10) 3 else 2) { offset ->
          val barIdx = (i * 2 + offset).coerceAtMost(49)
          val lateBar =
            oneSecondBar(
              time = dec29RthStart.plusSeconds(barIdx.toLong()),
              price = 99.0 + barIdx * 0.5,
              volume = 25.0,
              seq = lateSeq++,
              ingestTs = lateStart.plusSeconds(i.toLong()),
            )
          h.setProcessingTime(lateStart.plusSeconds(i.toLong()).toEpochMilli())
          h.processElement1(StreamRecord(lateBar))
        }
        val live = newLiveBars[i]
        val emitTime = live.eventTs.plusSeconds(2)
        h.setProcessingTime(emitTime.toEpochMilli())
        h.processElement1(StreamRecord(live))
      }

      val postSeed = h.extractOutputValues().drop(baselineCount)
      assertEquals(newLiveBars.size, postSeed.size, "only new live bars may emit")
      assertEquals(0, h.numProcessingTimeTimers(), "no rebuild timer may be queued")
      assertEquals(50L, lateDroppedCount(metrics))
      postSeed.zip(newLiveBars).forEach { (actual, expected) ->
        assertEquals(expected.eventTs, actual.eventTs)
        assertEquals(expected.eventTs.plusSeconds(2), actual.ingestTs)
      }
      assertEquals(oracleOutputs, postSeed.map { it.payload })
    }
  }

  @Test
  fun `out-of-order late one-second bar filling an earlier gap is dropped without rewriting`() {
    val b1 = oneSecondBar(dec29RthStart, 140.0, seq = 1L)
    val b2 = oneSecondBar(dec29RthStart.plusSeconds(1), 140.1, seq = 2L)
    val lateGapFill = oneSecondBar(dec29RthStart.plusSeconds(2), 140.2, seq = 3L, ingestTs = dec29RthStart.plusSeconds(19))
    val b4 = oneSecondBar(dec29RthStart.plusSeconds(3), 140.3, seq = 4L)
    val b5 = oneSecondBar(dec29RthStart.plusSeconds(4), 140.4, seq = 5L)

    val oraclePayload =
      harness().use { oracle ->
        oracle.open()
        for (bar in listOf(b1, b2, b4, b5)) {
          oracle.setProcessingTime(bar.eventTs.plusSeconds(3).toEpochMilli())
          oracle.processElement1(StreamRecord(bar))
        }
        oracle.extractOutputValues().last().payload
      }

    val metrics = InterceptingOperatorMetricGroup()
    harness(metrics).use { h ->
      h.open()
      for (bar in listOf(b1, b2, b4)) {
        h.setProcessingTime(bar.eventTs.plusSeconds(3).toEpochMilli())
        h.processElement1(StreamRecord(bar))
      }
      assertEquals(3, h.extractOutputValues().size)

      h.setProcessingTime(dec29RthStart.plusSeconds(19).toEpochMilli())
      h.processElement1(StreamRecord(lateGapFill))

      assertEquals(3, h.extractOutputValues().size, "late gap-filling 1s bar must not rewrite past cuts")
      assertEquals(0, h.numProcessingTimeTimers())
      assertEquals(1L, lateDroppedCount(metrics))

      h.setProcessingTime(b5.eventTs.plusSeconds(3).toEpochMilli())
      h.processElement1(StreamRecord(b5))

      assertEquals(4, h.extractOutputValues().size)
      assertEquals(oraclePayload, h.extractOutputValues().last().payload)
    }
  }

  @Test
  fun `restoring a mid-rebuild one-second savepoint retires rebuild and flushes newer unemitted bars`() {
    val bars =
      (0..41).map { i ->
        oneSecondBar(dec29RthStart.plusSeconds(i.toLong()), 140.0 + i * 0.05, volume = 100.0, seq = i.toLong())
      }
    val config = FlinkTaConfig.fromEnv()
    val retainedBars =
      maxOf(
        61,
        signalHistoryLimit(
          config.vwapWindow,
          config.realizedVolWindow,
          Duration.ofSeconds(1),
        ),
      )
    val oracleOutputs =
      harness().use { oracle ->
        oracle.open()
        for (bar in bars) {
          oracle.setProcessingTime(bar.eventTs.plusSeconds(2).toEpochMilli())
          oracle.processElement1(StreamRecord(bar))
        }
        oracle.extractOutputValues().takeLast(2).map { it.payload }
      }

    val snapshotTime = dec29RthStart.plusSeconds(42).toEpochMilli()
    val seeder =
      object : KeyedCoProcessFunction<String, Envelope<MicroBarPayload>, Envelope<QuotePayload>, Envelope<TaSignalsPayload>>() {
        private lateinit var canonicalBars: MapState<String, CanonicalSignalBar>
        private lateinit var inputRevisions: MapState<String, SignalInputRevision>
        private lateinit var outputRevisions: MapState<String, Long>
        private lateinit var sessionDate: ValueState<String>
        private lateinit var accumulator: ValueState<IndicatorAccumulator>
        private lateinit var pendingRebuild: ValueState<SignalRebuildState>
        private lateinit var queuedRebuildFrom: ValueState<Instant>
        private lateinit var rebuildTimer: ValueState<Long>

        override fun open(openContext: OpenContext) {
          val namespace = "canonical-v3-${signalStateNamespace(Duration.ofSeconds(1), SignalBarTimestampAnchor.END)}"
          canonicalBars =
            runtimeContext.getMapState(
              MapStateDescriptor("$namespace-bars", String::class.java, CanonicalSignalBar::class.java),
            )
          inputRevisions =
            runtimeContext.getMapState(
              MapStateDescriptor("$namespace-input-revisions", String::class.java, SignalInputRevision::class.java),
            )
          outputRevisions =
            runtimeContext.getMapState(
              MapStateDescriptor("$namespace-output-revisions", String::class.java, Long::class.java),
            )
          sessionDate = runtimeContext.getState(ValueStateDescriptor("$namespace-date", String::class.java))
          accumulator = runtimeContext.getState(ValueStateDescriptor("$namespace-indicators", IndicatorAccumulator::class.java))
          pendingRebuild = runtimeContext.getState(ValueStateDescriptor("$namespace-pending-rebuild-v1", SignalRebuildState::class.java))
          queuedRebuildFrom = runtimeContext.getState(ValueStateDescriptor("$namespace-queued-rebuild-from-v1", Instant::class.java))
          rebuildTimer = runtimeContext.getState(ValueStateDescriptor("$namespace-rebuild-timer-v1", Long::class.java))
        }

        override fun processElement1(
          value: Envelope<MicroBarPayload>,
          ctx: Context,
          out: Collector<Envelope<TaSignalsPayload>>,
        ) {
          val committed = bars.subList(0, 40)
          val pendingUnemitted = bars[40]
          val canonicalList = (committed + pendingUnemitted).map { CanonicalSignalBar(it, null) }
          var acc = IndicatorAccumulator()
          for (bar in committed) {
            acc = advanceIndicators(acc, bar.payload, Duration.ofSeconds(1), retainedBars)
            canonicalBars.put(bar.payload.t.toString(), CanonicalSignalBar(bar, null))
            inputRevisions.put(bar.payload.t.toString(), SignalInputRevision(bar.ingestTs, bar.seq))
            outputRevisions.put(bar.payload.t.toString(), bar.ingestTs.toEpochMilli())
          }
          canonicalBars.put(pendingUnemitted.payload.t.toString(), CanonicalSignalBar(pendingUnemitted, null))
          inputRevisions.put(pendingUnemitted.payload.t.toString(), SignalInputRevision(pendingUnemitted.ingestTs, pendingUnemitted.seq))
          sessionDate.update("2026-12-29")
          accumulator.update(acc)
          pendingRebuild.update(SignalRebuildState("2026-12-29", canonicalList, bars[0].payload.t, index = 10))
          queuedRebuildFrom.update(pendingUnemitted.payload.t)
          val scheduledTimer = ctx.timerService().currentProcessingTime() + 1L
          rebuildTimer.update(scheduledTimer)
          ctx.timerService().registerProcessingTimeTimer(scheduledTimer)
        }

        override fun processElement2(
          value: Envelope<QuotePayload>,
          ctx: Context,
          out: Collector<Envelope<TaSignalsPayload>>,
        ) = Unit
      }

    val snapshot =
      KeyedTwoInputStreamOperatorTestHarness(
        KeyedCoProcessOperator(seeder),
        KeySelector<Envelope<MicroBarPayload>, String> { it.symbol },
        KeySelector<Envelope<QuotePayload>, String> { it.symbol },
        Types.STRING,
      ).use { h ->
        h.open()
        h.setProcessingTime(snapshotTime)
        h.processElement1(StreamRecord(bars[0]))
        h.snapshot(1, snapshotTime)
      }

    harness().use { restored ->
      restored.initializeState(snapshot)
      restored.open()
      restored.setProcessingTime(snapshotTime + 1L)
      restored.setProcessingTime(bars[41].eventTs.plusSeconds(2).toEpochMilli())
      restored.processElement1(StreamRecord(bars[41]))

      val actual = restored.extractOutputValues()
      assertEquals(0, restored.numProcessingTimeTimers(), "saved rebuild timer must be retired")
      assertEquals(listOf(bars[40].eventTs, bars[41].eventTs), actual.map { it.eventTs })
      assertEquals(oracleOutputs, actual.map { it.payload })
    }
  }

  @Test
  fun `restoring a partial-suffix mid-rebuild savepoint preserves already-published bars`() {
    val bars =
      (0..42).map { i ->
        oneSecondBar(dec29RthStart.plusSeconds(i.toLong()), 140.0 + i * 0.05, volume = 100.0, seq = i.toLong())
      }
    val config = FlinkTaConfig.fromEnv()
    val retainedBars =
      maxOf(
        61,
        signalHistoryLimit(
          config.vwapWindow,
          config.realizedVolWindow,
          Duration.ofSeconds(1),
        ),
      )
    val oracleOutputs =
      harness().use { oracle ->
        oracle.open()
        for (bar in bars) {
          oracle.setProcessingTime(bar.eventTs.plusSeconds(2).toEpochMilli())
          oracle.processElement1(StreamRecord(bar))
        }
        oracle.extractOutputValues().takeLast(2).map { it.payload }
      }

    val snapshotTime = dec29RthStart.plusSeconds(43).toEpochMilli()
    val seeder =
      object : KeyedCoProcessFunction<String, Envelope<MicroBarPayload>, Envelope<QuotePayload>, Envelope<TaSignalsPayload>>() {
        private lateinit var canonicalBars: MapState<String, CanonicalSignalBar>
        private lateinit var inputRevisions: MapState<String, SignalInputRevision>
        private lateinit var outputRevisions: MapState<String, Long>
        private lateinit var sessionDate: ValueState<String>
        private lateinit var accumulator: ValueState<IndicatorAccumulator>
        private lateinit var pendingRebuild: ValueState<SignalRebuildState>
        private lateinit var queuedRebuildFrom: ValueState<Instant>
        private lateinit var rebuildTimer: ValueState<Long>

        override fun open(openContext: OpenContext) {
          val namespace = "canonical-v3-${signalStateNamespace(Duration.ofSeconds(1), SignalBarTimestampAnchor.END)}"
          canonicalBars =
            runtimeContext.getMapState(
              MapStateDescriptor("$namespace-bars", String::class.java, CanonicalSignalBar::class.java),
            )
          inputRevisions =
            runtimeContext.getMapState(
              MapStateDescriptor("$namespace-input-revisions", String::class.java, SignalInputRevision::class.java),
            )
          outputRevisions =
            runtimeContext.getMapState(
              MapStateDescriptor("$namespace-output-revisions", String::class.java, Long::class.java),
            )
          sessionDate = runtimeContext.getState(ValueStateDescriptor("$namespace-date", String::class.java))
          accumulator = runtimeContext.getState(ValueStateDescriptor("$namespace-indicators", IndicatorAccumulator::class.java))
          pendingRebuild = runtimeContext.getState(ValueStateDescriptor("$namespace-pending-rebuild-v1", SignalRebuildState::class.java))
          queuedRebuildFrom = runtimeContext.getState(ValueStateDescriptor("$namespace-queued-rebuild-from-v1", Instant::class.java))
          rebuildTimer = runtimeContext.getState(ValueStateDescriptor("$namespace-rebuild-timer-v1", Long::class.java))
        }

        override fun processElement1(
          value: Envelope<MicroBarPayload>,
          ctx: Context,
          out: Collector<Envelope<TaSignalsPayload>>,
        ) {
          val committed = bars.subList(0, 40)
          val alreadyPublished = bars[40]
          val unpublished = bars[41]
          val mutatedHistorical = bars[0].copy(payload = bars[0].payload.copy(c = 99.0, o = 99.0, h = 99.0, l = 99.0))
          var acc = IndicatorAccumulator()
          for (bar in committed) {
            acc = advanceIndicators(acc, bar.payload, Duration.ofSeconds(1), retainedBars)
            canonicalBars.put(bar.payload.t.toString(), CanonicalSignalBar(bar, null))
            inputRevisions.put(bar.payload.t.toString(), SignalInputRevision(bar.ingestTs, bar.seq))
            outputRevisions.put(bar.payload.t.toString(), bar.ingestTs.toEpochMilli())
          }
          canonicalBars.put(mutatedHistorical.payload.t.toString(), CanonicalSignalBar(mutatedHistorical, null))
          canonicalBars.put(alreadyPublished.payload.t.toString(), CanonicalSignalBar(alreadyPublished, null))
          inputRevisions.put(alreadyPublished.payload.t.toString(), SignalInputRevision(alreadyPublished.ingestTs, alreadyPublished.seq))
          outputRevisions.put(alreadyPublished.payload.t.toString(), alreadyPublished.ingestTs.toEpochMilli())
          canonicalBars.put(unpublished.payload.t.toString(), CanonicalSignalBar(unpublished, null))
          inputRevisions.put(unpublished.payload.t.toString(), SignalInputRevision(unpublished.ingestTs, unpublished.seq))
          val canonicalList = listOf(mutatedHistorical) + committed.drop(1) + listOf(alreadyPublished, unpublished)
          sessionDate.update("2026-12-29")
          accumulator.update(acc)
          pendingRebuild.update(
            SignalRebuildState("2026-12-29", canonicalList.map { CanonicalSignalBar(it, null) }, alreadyPublished.payload.t, index = 41),
          )
          queuedRebuildFrom.update(unpublished.payload.t)
          val scheduledTimer = ctx.timerService().currentProcessingTime() + 1L
          rebuildTimer.update(scheduledTimer)
          ctx.timerService().registerProcessingTimeTimer(scheduledTimer)
        }

        override fun processElement2(
          value: Envelope<QuotePayload>,
          ctx: Context,
          out: Collector<Envelope<TaSignalsPayload>>,
        ) = Unit
      }

    val snapshot =
      KeyedTwoInputStreamOperatorTestHarness(
        KeyedCoProcessOperator(seeder),
        KeySelector<Envelope<MicroBarPayload>, String> { it.symbol },
        KeySelector<Envelope<QuotePayload>, String> { it.symbol },
        Types.STRING,
      ).use { h ->
        h.open()
        h.setProcessingTime(snapshotTime)
        h.processElement1(StreamRecord(bars[0]))
        h.snapshot(1, snapshotTime)
      }

    harness().use { restored ->
      restored.initializeState(snapshot)
      restored.open()
      restored.setProcessingTime(snapshotTime + 1L)
      restored.setProcessingTime(bars[42].eventTs.plusSeconds(2).toEpochMilli())
      restored.processElement1(StreamRecord(bars[42]))

      val actual = restored.extractOutputValues()
      assertEquals(0, restored.numProcessingTimeTimers(), "saved rebuild timer must be retired")
      assertEquals(
        listOf(bars[41].eventTs, bars[42].eventTs),
        actual.map { it.eventTs },
        "already-published bar 40 must not be re-emitted",
      )
      assertEquals(oracleOutputs, actual.map { it.payload })
    }
  }

  @Test
  fun `exact recent duplicate is inert and session rollover rejects prior-session late bars`() {
    val dec29Bars = (0..5).map { i -> oneSecondBar(dec29RthStart.plusSeconds(i.toLong()), 140.0 + i * 0.1, seq = i.toLong()) }
    val dec30Bar0 = oneSecondBar(dec30Open, 150.0, seq = 100L)
    val dec30Bar1 = oneSecondBar(dec30Open.plusSeconds(1), 150.2, seq = 101L)

    val metrics = InterceptingOperatorMetricGroup()
    harness(metrics).use { h ->
      h.open()
      for (bar in dec29Bars) {
        h.setProcessingTime(bar.eventTs.plusSeconds(2).toEpochMilli())
        h.processElement1(StreamRecord(bar))
      }
      assertEquals(6, h.extractOutputValues().size)

      h.processElement1(StreamRecord(dec29Bars.last()))
      assertEquals(6, h.extractOutputValues().size, "exact recent duplicate must be inert")
      assertEquals(0L, lateDroppedCount(metrics), "exact recent duplicate must not count as dropped late bar")

      h.setProcessingTime(dec30Bar0.eventTs.plusSeconds(2).toEpochMilli())
      h.processElement1(StreamRecord(dec30Bar0))
      val rolled = h.extractOutputValues().last()
      assertEquals(7, h.extractOutputValues().size)
      assertEquals(150.0, assertNotNull(rolled.payload.vwap).session)
      assertNull(rolled.payload.ema)
      assertNull(rolled.payload.rsi14)
      assertNull(rolled.payload.vol_realized)

      h.processElement1(StreamRecord(dec29Bars.last()))
      assertEquals(7, h.extractOutputValues().size, "prior-session late bar must be ignored")
      assertEquals(1L, lateDroppedCount(metrics))

      h.setProcessingTime(dec30Bar1.eventTs.plusSeconds(2).toEpochMilli())
      h.processElement1(StreamRecord(dec30Bar1))
      val nextOutputs = h.extractOutputValues()
      assertEquals(8, nextOutputs.size)
      assertEquals(150.1, assertNotNull(nextOutputs.last().payload.vwap).session)
    }

    val function = TaSignalsFunction(FlinkTaConfig.fromEnv(), Duration.ofSeconds(1), SignalBarTimestampAnchor.END, false)
    val bytes =
      ByteArrayOutputStream()
        .apply { ObjectOutputStream(this).use { it.writeObject(function) } }
        .toByteArray()
    val restored = ObjectInputStream(ByteArrayInputStream(bytes)).use { it.readObject() }
    assertTrue(restored is TaSignalsFunction)
  }

  @Test
  fun `integrated microbar frontier as-of quotes and causal 1s signals survive savepoint restore`() {
    fun trade(
      eventTs: Instant,
      price: Double,
      offset: Long,
      partition: Int = 0,
      source: String = "ws",
    ) = RecordedTrade(
      Envelope(
        ingestTs = eventTs.plusMillis(20),
        eventTs = eventTs,
        feed = "iex",
        channel = "trades",
        symbol = "NVDA",
        seq = offset,
        payload = TradePayload(price, 10.0, eventTs),
        source = source,
      ),
      "torghut.trades.v1",
      partition,
      offset,
    )

    fun quote(
      eventTs: Instant,
      bid: Double,
      seq: Long,
    ) = Envelope(
      ingestTs = eventTs.plusMillis(5),
      eventTs = eventTs,
      feed = "iex",
      channel = "quotes",
      symbol = "NVDA",
      seq = seq,
      payload = QuotePayload(bp = bid, bs = 100.0, ap = bid + 0.02, `as` = 120.0, t = eventTs),
      isFinal = true,
      source = "ws",
      version = 2,
    )

    val cfg = FlinkTaConfig.fromEnv().copy(quoteStaleAfterMs = 15_000L)
    val microHarness = {
      KeyedOneInputStreamOperatorTestHarness(
        MicrobarOperator(),
        KeySelector<RecordedTrade, String> { it.envelope.symbol },
        Types.STRING,
      )
    }
    val signalHarness = { metrics: InterceptingOperatorMetricGroup ->
      KeyedTwoInputStreamOperatorTestHarness(
        object : KeyedCoProcessOperator<String, Envelope<MicroBarPayload>, Envelope<QuotePayload>, Envelope<TaSignalsPayload>>(
          TaSignalsFunction(cfg, Duration.ofSeconds(1), SignalBarTimestampAnchor.END, false),
        ) {
          override fun getMetricGroup(): OperatorMetricGroup = metrics
        },
        KeySelector<Envelope<MicroBarPayload>, String> { it.symbol },
        KeySelector<Envelope<QuotePayload>, String> { it.symbol },
        Types.STRING,
      )
    }

    val sec1 = dec29RthStart
    val sec2 = dec29RthStart.plusSeconds(1)
    val sec3 = dec29RthStart.plusSeconds(2)
    val quoteSec1 = quote(sec1.minusMillis(100), bid = 140.10, seq = 1L)
    val quoteSec2 = quote(sec2.minusMillis(100), bid = 140.20, seq = 2L)
    val quoteLagAfterSec2 = quote(sec2.plusSeconds(3), bid = 149.99, seq = 3L)
    val quoteSec3 = quote(sec3.minusMillis(100), bid = 140.30, seq = 4L)

    val (microSnapshot, signalSnapshot) =
      microHarness().use { mh ->
        signalHarness(InterceptingOperatorMetricGroup()).use { sh ->
          mh.open()
          sh.open()
          mh.setProcessingTime(sec2.plusMillis(3_700).toEpochMilli())
          sh.setProcessingTime(sec2.plusMillis(3_700).toEpochMilli())

          mh.processElement(StreamRecord(trade(sec1.minusMillis(500), 140.11, offset = 1L)))
          mh.processElement(StreamRecord(trade(sec2.minusMillis(500), 140.21, offset = 2L)))
          mh.processWatermark(Watermark(sec2.toEpochMilli()))
          val initialBars = mh.extractOutputValues()
          assertEquals(listOf(sec1, sec2), initialBars.map { it.eventTs })

          listOf(quoteSec1, quoteSec2, quoteLagAfterSec2).forEach { sh.processElement2(StreamRecord(it)) }
          initialBars.forEach { sh.processElement1(StreamRecord(it)) }

          val initialSignals = sh.extractOutputValues()
          assertEquals(listOf(sec1, sec2), initialSignals.map { it.eventTs })
          assertEquals(140.10, assertNotNull(initialSignals[0].payload.imbalance).bid_px)
          assertEquals(140.20, assertNotNull(initialSignals[1].payload.imbalance).bid_px)

          val savedMicro = mh.snapshot(1, sec2.plusSeconds(4).toEpochMilli())
          val savedSignal = sh.snapshot(1, sec2.plusSeconds(4).toEpochMilli())
          savedMicro to savedSignal
        }
      }

    val restoredMetrics = InterceptingOperatorMetricGroup()
    microHarness().use { mh ->
      signalHarness(restoredMetrics).use { sh ->
        mh.initializeState(microSnapshot)
        sh.initializeState(signalSnapshot)
        mh.open()
        sh.open()
        val replayTime = sec2.plusSeconds(15_938)
        mh.setProcessingTime(replayTime.toEpochMilli())
        sh.setProcessingTime(replayTime.toEpochMilli())

        mh.processElement(StreamRecord(trade(sec1.minusMillis(400), 130.0, offset = 100L, source = "rest")))
        mh.processElement(StreamRecord(trade(sec2.minusMillis(400), 131.0, offset = 101L, source = "rest")))
        mh.processElement(StreamRecord(trade(sec3.minusMillis(400), 140.31, offset = 102L)))
        mh.processWatermark(Watermark(sec3.toEpochMilli()))

        assertEquals(listOf(100L, 101L), mh.getSideOutput(MicrobarProcessFunction.lateTradeOutput).map { it.value.offset })
        val liveBars = mh.extractOutputValues()
        assertEquals(listOf(sec3), liveBars.map { it.eventTs })

        sh.processElement1(StreamRecord(oneSecondBar(sec2, price = 131.0, volume = 50.0, seq = 999L, ingestTs = replayTime)))
        sh.processElement2(StreamRecord(quoteSec3))
        liveBars.forEach { sh.processElement1(StreamRecord(it)) }

        assertEquals(1L, lateDroppedCount(restoredMetrics))
        assertEquals(0, sh.numProcessingTimeTimers())
        val restoredSignals = sh.extractOutputValues()
        assertEquals(listOf(sec3), restoredSignals.map { it.eventTs })
        assertEquals(140.30, assertNotNull(restoredSignals.single().payload.imbalance).bid_px)
      }
    }
  }

  @Test
  fun `restored pending and queued sessions emit only their unseen seconds before today's bars`() {
    val starts = listOf(dec29RthStart.minus(Duration.ofDays(1)), dec29RthStart, dec30Open)
    val days =
      starts.mapIndexed { day, start ->
        (0..3).map { second ->
          oneSecondBar(start.plusSeconds(second.toLong()), 100.0 + day * 20 + second, seq = (day * 10 + second).toLong())
        }
      }
    val published = setOf(days[0][0], days[0][1], days[1][0])
    val release = days[2].last()
    val expected =
      harness().use { oracle ->
        oracle.open()
        for (bar in days.flatten()) oracle.processElement1(StreamRecord(bar))
        val seen = published.map { it.eventTs }.toSet()
        oracle.extractOutputValues().filter { it.eventTs !in seen }
      }
    val seeder =
      object : KeyedCoProcessFunction<String, Envelope<MicroBarPayload>, Envelope<QuotePayload>, Envelope<TaSignalsPayload>>() {
        override fun processElement1(
          value: Envelope<MicroBarPayload>,
          ctx: Context,
          out: Collector<Envelope<TaSignalsPayload>>,
        ) {
          val ns = "canonical-v3-${signalStateNamespace(Duration.ofSeconds(1), SignalBarTimestampAnchor.END)}"

          fun rebuild(day: Int): SignalRebuildState =
            SignalRebuildState(
              starts[day].toString().take(10),
              days[day].map { CanonicalSignalBar(it, null) },
              starts[day],
            )

          val seed = advanceIndicators(IndicatorAccumulator(), days[0][0].payload, Duration.ofSeconds(1), 61)
          runtimeContext
            .getState(ValueStateDescriptor("$ns-pending-rebuild-v1", SignalRebuildState::class.java))
            .update(rebuild(0).copy(index = 1, indicators = seed))
          runtimeContext
            .getListState(ListStateDescriptor("$ns-closed-session-rebuilds-v1", SignalRebuildState::class.java))
            .add(rebuild(1))
          runtimeContext.getState(ValueStateDescriptor("$ns-date", String::class.java)).update("2026-12-30")
          val outputs = runtimeContext.getMapState(MapStateDescriptor("$ns-output-revisions", String::class.java, Long::class.java))
          for (bar in published) outputs.put(bar.eventTs.toString(), bar.ingestTs.toEpochMilli())
          val current = runtimeContext.getMapState(MapStateDescriptor("$ns-bars", String::class.java, CanonicalSignalBar::class.java))
          for (bar in days[2].dropLast(1)) current.put(bar.eventTs.toString(), CanonicalSignalBar(bar, null))
          val timer = ctx.timerService().currentProcessingTime() + 1L
          runtimeContext.getState(ValueStateDescriptor("$ns-rebuild-timer-v1", Long::class.java)).update(timer)
          ctx.timerService().registerProcessingTimeTimer(timer)
        }

        override fun processElement2(
          value: Envelope<QuotePayload>,
          ctx: Context,
          out: Collector<Envelope<TaSignalsPayload>>,
        ) = Unit
      }
    val time = release.ingestTs.toEpochMilli()
    val snapshot =
      KeyedTwoInputStreamOperatorTestHarness(
        KeyedCoProcessOperator(seeder),
        KeySelector<Envelope<MicroBarPayload>, String> { it.symbol },
        KeySelector<Envelope<QuotePayload>, String> { it.symbol },
        Types.STRING,
      ).use { h ->
        h.open()
        h.setProcessingTime(time)
        h.processElement1(StreamRecord(release))
        h.snapshot(1, time)
      }
    harness().use { restored ->
      restored.initializeState(snapshot)
      restored.open()
      restored.setProcessingTime(time + 1L)
      restored.processElement1(StreamRecord(release))
      val actual = restored.extractOutputValues()
      assertEquals(expected.map { it.eventTs }, actual.map { it.eventTs })
      assertEquals(expected.map { it.payload }, actual.map { it.payload })
      assertEquals(0, restored.numProcessingTimeTimers())
    }
  }

  @Test
  fun `sparse IEX websocket trades warm up all 1s indicators, reset on long quiet gaps, and recover from legacy contiguous false`() {
    val parser = OneInputStreamOperatorTestHarness(StreamFlatMap(ParseRecordedTrade()))
    val cfg = FlinkTaConfig.fromEnv().copy(quoteStaleAfterMs = 15_000L)
    val micro =
      KeyedOneInputStreamOperatorTestHarness(
        MicrobarOperator(),
        KeySelector<RecordedTrade, String> { it.envelope.symbol },
        Types.STRING,
      )
    val signalHarness = {
      KeyedTwoInputStreamOperatorTestHarness(
        KeyedCoProcessOperator(
          TaSignalsFunction(cfg, Duration.ofSeconds(1), SignalBarTimestampAnchor.END, false),
        ),
        KeySelector<Envelope<MicroBarPayload>, String> { it.symbol },
        KeySelector<Envelope<QuotePayload>, String> { it.symbol },
        Types.STRING,
      )
    }

    val rawRecords = mutableListOf<ArchiveKafkaRecord>()
    var offset = 0L
    var elapsed = 0L
    for (index in 0..39) {
      elapsed += if (index == 0) 0L else 3L + (index % 5)
      val ts = dec30Open.plusSeconds(elapsed).minusMillis(200)
      val price = 25.0 + index * 0.02
      val body =
        """{"ingestTs":"${ts.plusMillis(20)}","eventTs":"$ts","feed":"iex","channel":"trades","symbol":"INTC","seq":$offset,""" +
          """"payload":{"p":$price,"s":100,"t":"$ts"},"source":"ws"}"""
      rawRecords += ArchiveKafkaRecord("torghut.trades.v1", 0, offset++, body)
    }
    // Non-final latest REST sample must still be rejected from trade-volume microbars.
    val latestTs = dec30Open.plusSeconds(elapsed + 1L).minusMillis(200)
    rawRecords +=
      ArchiveKafkaRecord(
        "torghut.trades.v1",
        0,
        offset++,
        """{"ingestTs":"${latestTs.plusMillis(100)}","eventTs":"$latestTs","feed":"iex",""" +
          """"channel":"trades","symbol":"INTC","seq":$offset,"isFinal":false,""" +
          """"payload":{"p":99.0,"s":500,"t":"$latestTs"},"source":"rest_latest"}""",
      )

    val parsedTrades =
      parser.use { p ->
        p.open()
        rawRecords.forEach { p.processElement(StreamRecord(it)) }
        p.extractOutputValues()
      }
    assertEquals(40, parsedTrades.size)
    assertTrue(parsedTrades.all { it.envelope.source == "ws" })

    val initialSnapshot =
      micro.use { mh ->
        signalHarness().use { sh ->
          mh.open()
          sh.open()
          parsedTrades.forEach { trade ->
            mh.processElement(StreamRecord(trade))
            val qTs = trade.envelope.eventTs
            val quote =
              Envelope(
                ingestTs = qTs.plusMillis(5),
                eventTs = qTs,
                feed = "iex",
                channel = "quotes",
                symbol = "INTC",
                seq = trade.offset,
                payload = QuotePayload(bp = 25.0, bs = 300.0, ap = 25.02, `as` = 100.0, t = qTs),
                isFinal = true,
                source = "ws",
                version = 2,
              )
            sh.processElement2(StreamRecord(quote))
          }
          val lastEnd = dec30Open.plusSeconds(elapsed + 1L)
          mh.processWatermark(Watermark(lastEnd.toEpochMilli()))
          val bars = mh.extractOutputValues()
          assertEquals(40, bars.size)
          bars.forEach { bar ->
            sh.setProcessingTime(bar.eventTs.plusSeconds(2).toEpochMilli())
            sh.processElement1(StreamRecord(bar))
          }
          val warmed = sh.extractOutputValues().last().payload
          assertNotNull(warmed.ema)
          assertNotNull(warmed.macd)
          assertNotNull(warmed.rsi14)
          assertNotNull(warmed.boll)
          assertNotNull(warmed.vwap?.session)
          assertNotNull(warmed.vwap?.w5m)
          assertNotNull(warmed.vol_realized)
          assertNotNull(warmed.imbalance)

          // >30s quiet gap clears recursive/tail indicators while keeping session VWAP.
          val gapTime = lastEnd.plusSeconds(31)
          sh.setProcessingTime(gapTime.plusSeconds(2).toEpochMilli())
          sh.processElement1(StreamRecord(oneSecondBar(gapTime, 26.5, seq = 1000L, symbol = "INTC")))
          val afterGap = sh.extractOutputValues().last().payload
          assertNull(afterGap.ema)
          assertNull(afterGap.macd)
          assertNull(afterGap.rsi14)
          assertNull(afterGap.boll)
          assertNull(afterGap.vol_realized)
          assertNotNull(afterGap.vwap?.session)
          assertNotNull(afterGap.vwap?.w5m)

          sh.snapshot(1, gapTime.plusSeconds(3).toEpochMilli())
        }
      }

    // Legacy savepoint state with contiguous=false recovers all 1s indicators after post-gap warm-up.
    val legacySeeder =
      object : KeyedCoProcessFunction<String, Envelope<MicroBarPayload>, Envelope<QuotePayload>, Envelope<TaSignalsPayload>>() {
        override fun processElement1(
          value: Envelope<MicroBarPayload>,
          ctx: Context,
          out: Collector<Envelope<TaSignalsPayload>>,
        ) {
          val ns = "canonical-v3-${signalStateNamespace(Duration.ofSeconds(1), SignalBarTimestampAnchor.END)}"
          val date =
            value.eventTs
              .minusSeconds(1)
              .toString()
              .take(10)
          runtimeContext.getState(ValueStateDescriptor("$ns-date", String::class.java)).update(date)
          val acc =
            IndicatorAccumulator(
              count = 100,
              recent = listOf(value.payload),
              ema12 = 10.0,
              ema26 = 10.0,
              volume = 100.0,
              closeVolume = 2_500.0,
              contiguous = false,
            )
          runtimeContext.getState(ValueStateDescriptor("$ns-indicators", IndicatorAccumulator::class.java)).update(acc)
        }

        override fun processElement2(
          value: Envelope<QuotePayload>,
          ctx: Context,
          out: Collector<Envelope<TaSignalsPayload>>,
        ) = Unit
      }
    val legacySnapshot =
      KeyedTwoInputStreamOperatorTestHarness(
        KeyedCoProcessOperator(legacySeeder),
        KeySelector<Envelope<MicroBarPayload>, String> { it.symbol },
        KeySelector<Envelope<QuotePayload>, String> { it.symbol },
        Types.STRING,
      ).use { h ->
        h.open()
        h.processElement1(StreamRecord(oneSecondBar(dec30Open, 25.0, seq = 1L, symbol = "QQQ")))
        h.snapshot(1, dec30Open.plusSeconds(2).toEpochMilli())
      }
    assertNotNull(initialSnapshot)
    signalHarness().use { restored ->
      restored.initializeState(legacySnapshot)
      restored.open()
      var t = 0L
      for (i in 1..35) {
        t += 4L
        val ts = dec30Open.plusSeconds(t)
        restored.setProcessingTime(ts.plusSeconds(2).toEpochMilli())
        restored.processElement1(StreamRecord(oneSecondBar(ts, 500.0 + i * 0.05, seq = 10L + i, symbol = "QQQ")))
      }
      val recovered = restored.extractOutputValues().last().payload
      assertNotNull(recovered.ema)
      assertNotNull(recovered.macd)
      assertNotNull(recovered.rsi14)
      assertNotNull(recovered.boll)
      assertNotNull(recovered.vol_realized)
      assertNotNull(recovered.vwap?.session)
    }
  }
}
