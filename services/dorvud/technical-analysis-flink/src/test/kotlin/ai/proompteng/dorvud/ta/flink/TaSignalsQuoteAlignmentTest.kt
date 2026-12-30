package ai.proompteng.dorvud.ta.flink

import ai.proompteng.dorvud.platform.Envelope
import ai.proompteng.dorvud.platform.LATEST_REST_SOURCE
import ai.proompteng.dorvud.ta.stream.MicroBarPayload
import ai.proompteng.dorvud.ta.stream.QuotePayload
import ai.proompteng.dorvud.ta.stream.TaSignalsPayload
import org.apache.flink.api.common.functions.OpenContext
import org.apache.flink.api.common.serialization.SerializerConfigImpl
import org.apache.flink.api.common.state.ValueState
import org.apache.flink.api.common.state.ValueStateDescriptor
import org.apache.flink.api.common.typeinfo.Types
import org.apache.flink.api.java.functions.KeySelector
import org.apache.flink.api.java.typeutils.runtime.kryo.KryoSerializer
import org.apache.flink.runtime.checkpoint.CheckpointOptions
import org.apache.flink.runtime.state.memory.MemCheckpointStreamFactory
import org.apache.flink.streaming.api.functions.co.KeyedCoProcessFunction
import org.apache.flink.streaming.api.operators.OperatorSnapshotFinalizer
import org.apache.flink.streaming.api.operators.co.KeyedCoProcessOperator
import org.apache.flink.streaming.runtime.streamrecord.StreamRecord
import org.apache.flink.streaming.util.KeyedTwoInputStreamOperatorTestHarness
import org.apache.flink.util.Collector
import java.io.ByteArrayOutputStream
import java.io.ObjectOutputStream
import java.time.Duration
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class TaSignalsQuoteAlignmentTest {
  private val start = Instant.parse("2026-09-15T13:30:00Z")

  private fun config(quoteStaleAfterMs: Long = 15_000L): FlinkTaConfig = FlinkTaConfig.fromEnv().copy(quoteStaleAfterMs = quoteStaleAfterMs)

  private fun harness(
    cfg: FlinkTaConfig = config(),
    barDuration: Duration = Duration.ofSeconds(1),
    timestampAnchor: SignalBarTimestampAnchor = SignalBarTimestampAnchor.END,
    resetLegacyOneSecondState: Boolean = true,
  ) = KeyedTwoInputStreamOperatorTestHarness(
    KeyedCoProcessOperator(TaSignalsFunction(cfg, barDuration, timestampAnchor, resetLegacyOneSecondState)),
    KeySelector<Envelope<MicroBarPayload>, String> { it.symbol },
    KeySelector<Envelope<QuotePayload>, String> { it.symbol },
    Types.STRING,
  )

  private fun bar(
    barTime: Instant,
    price: Double = 120.0,
    symbol: String = "NVDA",
    seq: Long = 1L,
    ingestTs: Instant = barTime.plusMillis(3_700),
  ): Envelope<MicroBarPayload> =
    Envelope(
      ingestTs = ingestTs,
      eventTs = barTime,
      feed = "iex",
      channel = "bars",
      symbol = symbol,
      seq = seq,
      payload = MicroBarPayload(price, price, price, price, 10.0, price, 1, barTime),
      isFinal = true,
      source = "ta",
      version = 2,
    )

  private fun quote(
    eventTs: Instant,
    bid: Double,
    ask: Double = bid + 0.02,
    bidSize: Double = 100.0,
    askSize: Double = 120.0,
    symbol: String = "NVDA",
    seq: Long = 1L,
    ingestTs: Instant = eventTs.plusMillis(5),
    source: String = "ws",
    isFinal: Boolean = true,
    payloadTs: Instant = eventTs,
  ): Envelope<QuotePayload> =
    Envelope(
      ingestTs = ingestTs,
      eventTs = eventTs,
      feed = "iex",
      channel = "quotes",
      symbol = symbol,
      seq = seq,
      payload = QuotePayload(bid, bidSize, ask, askSize, payloadTs),
      isFinal = isFinal,
      source = source,
      version = 2,
    )

  private fun drainRebuild(
    h: KeyedTwoInputStreamOperatorTestHarness<String, Envelope<MicroBarPayload>, Envelope<QuotePayload>, Envelope<TaSignalsPayload>>,
  ) {
    repeat(10_000) {
      if (h.numProcessingTimeTimers() == 0) return
      h.setProcessingTime(h.processingTimeService.activeTimerTimestamps.min())
    }
    error("signal rebuild did not finish")
  }

  @Test
  fun `lagged microbars attach latest quote at or before bar end instead of losing imbalance`() {
    val cfg = config(quoteStaleAfterMs = 15_000L)
    harness(cfg).use { h ->
      h.open()
      var latestQuote: TimedQuoteState? = null
      var quoteSeq = 0L
      val allQuotes = mutableListOf<Envelope<QuotePayload>>()
      val expectedByBarEnd = mutableMapOf<Instant, QuotePayload>()
      val emittedBarEnds = mutableListOf<Instant>()
      var legacyAligned = 0
      var nextQuoteMs = 0L
      for (sec in 1..30) {
        val barEnd = start.plusSeconds(sec.toLong())
        val emitThroughMs = sec * 1_000L + 3_700L
        while (nextQuoteMs <= emitThroughMs) {
          val ts = start.plusMillis(nextQuoteMs)
          quoteSeq += 1L
          val q = quote(eventTs = ts, bid = 120.0 + nextQuoteMs / 100_000.0, seq = quoteSeq)
          h.processElement2(StreamRecord(q))
          allQuotes.add(q)
          if (quoteStateAccepts(latestQuote, q.eventTs)) {
            latestQuote = TimedQuoteState(eventTs = q.eventTs, payload = q.payload)
          }
          nextQuoteMs += 120L
        }
        expectedByBarEnd[barEnd] = allQuotes.last { !it.eventTs.isAfter(barEnd) }.payload
        if (freshQuotePayloadForBar(latestQuote, barEnd, cfg.quoteStaleAfterMs) != null) {
          legacyAligned += 1
        }
        emittedBarEnds.add(barEnd)
        h.processElement1(StreamRecord(bar(barTime = barEnd, seq = sec.toLong())))
      }
      assertEquals(0, legacyAligned)
      val outputs = h.extractOutputValues()
      assertEquals(emittedBarEnds.size, outputs.size)
      for (signal in outputs) {
        val expected = assertNotNull(expectedByBarEnd[signal.eventTs])
        val imbalance = assertNotNull(signal.payload.imbalance)
        assertEquals(expected.bp, imbalance.bid_px)
        assertEquals(expected.ap, imbalance.ask_px)
        assertEquals(expected.bs, imbalance.bid_sz)
        assertEquals(expected.`as`, imbalance.ask_sz)
        assertEquals(expected.ap - expected.bp, imbalance.spread)
      }
    }
  }

  @Test
  fun `minute start-anchored bars attach latest quote at or before minute end`() {
    val minuteStart = start
    val minuteEnd = minuteStart.plusSeconds(60)
    val beforeEnd = quote(eventTs = minuteEnd.minusMillis(250), bid = 150.00, seq = 1L)
    val afterEnd = quote(eventTs = minuteEnd.plusSeconds(3), bid = 151.00, seq = 2L)
    harness(barDuration = Duration.ofMinutes(1), timestampAnchor = SignalBarTimestampAnchor.START).use { h ->
      h.open()
      h.processElement2(StreamRecord(beforeEnd))
      h.processElement2(StreamRecord(afterEnd))
      h.processElement1(StreamRecord(bar(barTime = minuteStart, price = 150.50, ingestTs = minuteEnd.plusSeconds(3))))
      val imbalance =
        assertNotNull(
          h
            .extractOutputValues()
            .single()
            .payload.imbalance,
        )
      assertEquals(150.00, imbalance.bid_px)
      assertEquals(150.02, imbalance.ask_px)
    }
  }

  @Test
  fun `sub-millisecond boundaries block one-nanosecond lookahead and staleness`() {
    val barEnd = start.plusSeconds(10)
    val minusOneNano = quote(eventTs = barEnd.minusNanos(1), bid = 100.10, seq = 1L)
    val exact = quote(eventTs = barEnd, bid = 100.20, seq = 2L)
    val plusOneNano = quote(eventTs = barEnd.plusNanos(1), bid = 100.30, seq = 3L)

    harness().use { h ->
      h.open()
      h.processElement2(StreamRecord(minusOneNano))
      h.processElement2(StreamRecord(exact))
      h.processElement2(StreamRecord(plusOneNano))
      h.processElement1(StreamRecord(bar(barTime = barEnd, seq = 1L)))
      assertEquals(
        100.20,
        assertNotNull(
          h
            .extractOutputValues()
            .single()
            .payload.imbalance,
        ).bid_px,
      )
    }

    harness().use { h ->
      h.open()
      h.processElement2(StreamRecord(minusOneNano))
      h.processElement2(StreamRecord(plusOneNano))
      h.processElement1(StreamRecord(bar(barTime = barEnd, seq = 1L)))
      assertEquals(
        100.10,
        assertNotNull(
          h
            .extractOutputValues()
            .single()
            .payload.imbalance,
        ).bid_px,
      )
    }

    harness().use { h ->
      h.open()
      h.processElement2(StreamRecord(plusOneNano))
      h.processElement1(StreamRecord(bar(barTime = barEnd, seq = 1L)))
      assertNull(
        h
          .extractOutputValues()
          .single()
          .payload.imbalance,
      )
    }

    val subSecondBarEnd = start.plusSeconds(10).plusNanos(500)
    val priorBucket = quote(eventTs = start.plusSeconds(10), bid = 99.90, seq = 1L)
    val sameBucketFuture = quote(eventTs = subSecondBarEnd.plusNanos(1), bid = 100.90, seq = 2L)
    harness().use { h ->
      h.open()
      h.processElement2(StreamRecord(priorBucket))
      h.processElement2(StreamRecord(sameBucketFuture))
      h.processElement1(StreamRecord(bar(barTime = subSecondBarEnd, seq = 1L)))
      assertEquals(
        99.90,
        assertNotNull(
          h
            .extractOutputValues()
            .single()
            .payload.imbalance,
        ).bid_px,
      )
    }

    val freshEdge = barEnd.minusMillis(15_000)
    val staleEdge = freshEdge.minusNanos(1)
    assertTrue(isQuoteFreshForBar(freshEdge, barEnd, 15_000L))
    assertFalse(isQuoteFreshForBar(staleEdge, barEnd, 15_000L))

    harness(config(quoteStaleAfterMs = 15_000L)).use { h ->
      h.open()
      h.processElement2(StreamRecord(quote(eventTs = freshEdge, bid = 101.00, seq = 1L)))
      h.processElement1(StreamRecord(bar(barTime = barEnd, seq = 1L)))
      assertEquals(
        101.00,
        assertNotNull(
          h
            .extractOutputValues()
            .single()
            .payload.imbalance,
        ).bid_px,
      )
    }

    harness(config(quoteStaleAfterMs = 15_000L)).use { h ->
      h.open()
      h.processElement2(StreamRecord(quote(eventTs = staleEdge, bid = 101.00, seq = 1L)))
      h.processElement1(StreamRecord(bar(barTime = barEnd, seq = 1L)))
      assertNull(
        h
          .extractOutputValues()
          .single()
          .payload.imbalance,
      )
    }
  }

  @Test
  fun `invalid and non-live quotes are rejected while valid rest_latest quotes are accepted`() {
    val barEnd = start.plusSeconds(20)
    val valid = quote(eventTs = barEnd.minusMillis(500), bid = 120.00, ask = 120.02, seq = 1L, source = "ws")
    val invalidQuotes =
      listOf(
        quote(eventTs = barEnd.minusMillis(100), bid = 120.05, ask = 120.02, seq = 2L),
        quote(eventTs = barEnd.minusMillis(90), bid = 0.0, ask = 120.02, bidSize = 0.0, seq = 3L),
        quote(eventTs = barEnd.minusMillis(80), bid = 120.00, ask = 0.0, askSize = 0.0, seq = 4L),
        quote(eventTs = barEnd.minusMillis(70), bid = -1.0, ask = 120.02, seq = 5L),
        quote(eventTs = barEnd.minusMillis(60), bid = 120.00, ask = 120.02, bidSize = -1.0, seq = 6L),
        quote(eventTs = barEnd.minusMillis(50), bid = 120.00, ask = 120.02, askSize = Double.NaN, seq = 7L),
        quote(eventTs = barEnd.minusMillis(40), bid = Double.POSITIVE_INFINITY, ask = 120.02, seq = 8L),
        quote(eventTs = barEnd.minusMillis(30), bid = 120.00, ask = 120.02, isFinal = false, seq = 9L),
        quote(eventTs = barEnd.minusMillis(20), bid = 120.00, ask = 120.02, payloadTs = barEnd.minusMillis(21), seq = 10L),
        quote(eventTs = barEnd.minusMillis(10), bid = 121.00, ask = 121.02, source = "rest", seq = 11L),
        quote(eventTs = barEnd.minusMillis(5), bid = 122.00, ask = 122.02, source = "backfill", seq = 12L),
      )

    harness().use { h ->
      h.open()
      h.processElement2(StreamRecord(valid))
      invalidQuotes.forEach { h.processElement2(StreamRecord(it)) }
      h.processElement1(StreamRecord(bar(barTime = barEnd, seq = 1L)))
      val imbalance =
        assertNotNull(
          h
            .extractOutputValues()
            .single()
            .payload.imbalance,
        )
      assertEquals(120.00, imbalance.bid_px)
      assertEquals(120.02, imbalance.ask_px)
    }

    val restLatest = quote(eventTs = barEnd.minusMillis(100), bid = 123.00, ask = 123.04, seq = 2L, source = LATEST_REST_SOURCE)
    harness().use { h ->
      h.open()
      h.processElement2(StreamRecord(valid))
      h.processElement2(StreamRecord(restLatest))
      h.processElement1(StreamRecord(bar(barTime = barEnd, seq = 1L)))
      assertEquals(
        123.00,
        assertNotNull(
          h
            .extractOutputValues()
            .single()
            .payload.imbalance,
        ).bid_px,
      )
    }
  }

  @Test
  fun `equal timestamp ties resolve deterministically regardless of arrival order`() {
    val barEnd = start.plusSeconds(15)
    val ts = barEnd.minusNanos(123_456)
    val pairs =
      listOf(
        Triple(
          quote(eventTs = ts, bid = 100.00, source = "ws", seq = 1L),
          quote(eventTs = ts, bid = 101.00, source = LATEST_REST_SOURCE, seq = 99L),
          100.00,
        ),
        Triple(
          quote(eventTs = ts, bid = 100.00, source = "ws", seq = 1L),
          quote(eventTs = ts, bid = 102.00, source = "ws", seq = 2L),
          102.00,
        ),
        Triple(
          quote(eventTs = ts, bid = 100.00, source = "ws", seq = 5L, ingestTs = ts.plusMillis(1)),
          quote(eventTs = ts, bid = 103.00, source = "ws", seq = 5L, ingestTs = ts.plusMillis(2)),
          103.00,
        ),
        Triple(
          quote(eventTs = ts, bid = 100.00, ask = 100.05, source = "ws", seq = 5L, ingestTs = ts.plusMillis(1)),
          quote(eventTs = ts, bid = 104.00, ask = 104.05, source = "ws", seq = 5L, ingestTs = ts.plusMillis(1)),
          104.00,
        ),
      )

    for ((first, second, expectedBid) in pairs) {
      val forward =
        harness().use { h ->
          h.open()
          h.processElement2(StreamRecord(first))
          h.processElement2(StreamRecord(second))
          h.processElement1(StreamRecord(bar(barTime = barEnd, seq = 1L)))
          assertNotNull(
            h
              .extractOutputValues()
              .single()
              .payload.imbalance,
          )
        }
      val reverse =
        harness().use { h ->
          h.open()
          h.processElement2(StreamRecord(second))
          h.processElement2(StreamRecord(first))
          h.processElement1(StreamRecord(bar(barTime = barEnd, seq = 1L)))
          assertNotNull(
            h
              .extractOutputValues()
              .single()
              .payload.imbalance,
          )
        }
      assertEquals(forward, reverse)
      assertEquals(expectedBid, forward.bid_px)
    }
  }

  @Test
  fun `out-of-order minute quotes and bars preserve as-of semantics and frozen correction provenance`() {
    val barNoQuote = start
    val bar1 = start.plusSeconds(60)
    val bar2 = start.plusSeconds(120)
    val bar3 = start.plusSeconds(180)
    val q1 = quote(eventTs = bar1.plusSeconds(59).plusMillis(800), bid = 110.00, seq = 1L)
    val q2 = quote(eventTs = bar2.plusSeconds(59).plusMillis(800), bid = 111.00, seq = 2L)
    val q3 = quote(eventTs = bar3.plusSeconds(59).plusMillis(800), bid = 112.00, seq = 3L)

    harness(barDuration = Duration.ofMinutes(1), timestampAnchor = SignalBarTimestampAnchor.START).use { h ->
      h.open()
      h.processElement1(StreamRecord(bar(barTime = barNoQuote, seq = 1L)))
      assertNull(
        h
          .extractOutputValues()
          .single()
          .payload.imbalance,
      )

      h.processElement2(StreamRecord(q3))
      h.processElement2(StreamRecord(q1))
      h.processElement2(StreamRecord(q2))

      h.processElement1(StreamRecord(bar(barTime = bar3, seq = 2L)))
      h.processElement1(StreamRecord(bar(barTime = bar2, seq = 3L)))
      drainRebuild(h)
      h.processElement1(StreamRecord(bar(barTime = bar1, seq = 4L)))
      drainRebuild(h)

      val beforeCorrection =
        h
          .extractOutputValues()
          .groupBy { it.eventTs }
          .mapValues { (_, values) -> values.last().payload.imbalance }
      assertNull(beforeCorrection[barNoQuote])
      assertEquals(110.00, assertNotNull(beforeCorrection[bar1]).bid_px)
      assertEquals(111.00, assertNotNull(beforeCorrection[bar2]).bid_px)
      assertEquals(112.00, assertNotNull(beforeCorrection[bar3]).bid_px)

      h.processElement2(StreamRecord(quote(eventTs = start.plusSeconds(300), bid = 200.00, seq = 10L)))
      h.processElement1(StreamRecord(bar(barTime = barNoQuote, price = 99.0, seq = 5L, ingestTs = start.plusSeconds(301))))
      drainRebuild(h)

      val afterCorrection =
        h
          .extractOutputValues()
          .groupBy { it.eventTs }
          .mapValues { (_, values) -> values.last().payload.imbalance }
      assertNull(afterCorrection[barNoQuote])
      assertEquals(110.00, assertNotNull(afterCorrection[bar1]).bid_px)
      assertEquals(111.00, assertNotNull(afterCorrection[bar2]).bid_px)
      assertEquals(112.00, assertNotNull(afterCorrection[bar3]).bid_px)
    }
  }

  @Test
  fun `out-of-order quotes preserve as-of alignment for chronological one-second bars`() {
    val barNoQuote = start.plusSeconds(1)
    val bar1 = start.plusSeconds(10)
    val bar2 = start.plusSeconds(11)
    val bar3 = start.plusSeconds(12)
    val q1 = quote(eventTs = bar1.minusMillis(200), bid = 110.00, seq = 1L)
    val q2 = quote(eventTs = bar2.minusMillis(200), bid = 111.00, seq = 2L)
    val q3 = quote(eventTs = bar3.minusMillis(200), bid = 112.00, seq = 3L)

    harness().use { h ->
      h.open()
      h.processElement1(StreamRecord(bar(barTime = barNoQuote, seq = 1L)))
      assertNull(
        h
          .extractOutputValues()
          .single()
          .payload.imbalance,
      )

      h.processElement2(StreamRecord(q3))
      h.processElement2(StreamRecord(q1))
      h.processElement2(StreamRecord(q2))

      h.processElement1(StreamRecord(bar(barTime = bar1, seq = 2L)))
      h.processElement1(StreamRecord(bar(barTime = bar2, seq = 3L)))
      h.processElement1(StreamRecord(bar(barTime = bar3, seq = 4L)))

      val byBar =
        h
          .extractOutputValues()
          .associateBy { it.eventTs }
          .mapValues { (_, signal) -> signal.payload.imbalance }
      assertNull(byBar[barNoQuote])
      assertEquals(110.00, assertNotNull(byBar[bar1]).bid_px)
      assertEquals(111.00, assertNotNull(byBar[bar2]).bid_px)
      assertEquals(112.00, assertNotNull(byBar[bar3]).bid_px)
    }
  }

  @Test
  fun `checkpoint recovery and legacy quoteState migration preserve historical quotes`() {
    val barTime = start.plusSeconds(10)
    val q1 = quote(eventTs = barTime.minusMillis(150), bid = 130.00, seq = 1L)
    val qAhead = quote(eventTs = barTime.plusMillis(4_000), bid = 131.00, seq = 2L)

    val snapshot =
      harness().use { h ->
        h.open()
        h.processElement2(StreamRecord(q1))
        h.processElement2(StreamRecord(qAhead))
        h.snapshot(1, start.plusSeconds(14).toEpochMilli())
      }
    harness().use { h ->
      h.initializeState(snapshot)
      h.open()
      h.processElement1(StreamRecord(bar(barTime = barTime, seq = 1L)))
      assertEquals(
        130.00,
        assertNotNull(
          h
            .extractOutputValues()
            .single()
            .payload.imbalance,
        ).bid_px,
      )
    }

    val legacyNames =
      signalStateDescriptorNames(
        Duration.ofSeconds(1),
        SignalBarTimestampAnchor.END,
        resetLegacyOneSecondState = true,
      )
    val legacyFn =
      object : KeyedCoProcessFunction<String, Envelope<MicroBarPayload>, Envelope<QuotePayload>, Envelope<TaSignalsPayload>>() {
        private lateinit var quoteState: ValueState<TimedQuoteState>

        override fun open(openContext: OpenContext) {
          quoteState = runtimeContext.getState(ValueStateDescriptor(legacyNames.quote, TimedQuoteState::class.java))
        }

        override fun processElement1(
          value: Envelope<MicroBarPayload>,
          ctx: Context,
          out: Collector<Envelope<TaSignalsPayload>>,
        ) = Unit

        override fun processElement2(
          value: Envelope<QuotePayload>,
          ctx: Context,
          out: Collector<Envelope<TaSignalsPayload>>,
        ) {
          quoteState.update(TimedQuoteState(value.eventTs, value.payload))
        }
      }
    val legacySnapshot =
      KeyedTwoInputStreamOperatorTestHarness(
        KeyedCoProcessOperator(legacyFn),
        KeySelector<Envelope<MicroBarPayload>, String> { it.symbol },
        KeySelector<Envelope<QuotePayload>, String> { it.symbol },
        Types.STRING,
      ).use { h ->
        h.open()
        h.processElement2(StreamRecord(q1))
        h.snapshot(1, barTime.toEpochMilli())
      }

    harness(resetLegacyOneSecondState = true).use { h ->
      h.initializeState(legacySnapshot)
      h.open()
      h.processElement2(StreamRecord(qAhead))
      h.processElement1(StreamRecord(bar(barTime = barTime, seq = 1L)))
      assertEquals(
        130.00,
        assertNotNull(
          h
            .extractOutputValues()
            .single()
            .payload.imbalance,
        ).bid_px,
      )
    }

    harness(resetLegacyOneSecondState = true).use { h ->
      h.initializeState(legacySnapshot)
      h.open()
      h.processElement1(StreamRecord(bar(barTime = barTime, seq = 1L)))
      assertEquals(
        130.00,
        assertNotNull(
          h
            .extractOutputValues()
            .single()
            .payload.imbalance,
        ).bid_px,
      )
    }
  }

  @Test
  fun `pending async heap checkpoint isolates continued quote updates before serialization`() {
    val barTime = start.plusSeconds(10)
    val beforeCheckpoint = quote(eventTs = barTime.minusMillis(100), bid = 140.00, seq = 1L)
    val afterCheckpoint = quote(eventTs = barTime.minusMillis(10), bid = 141.00, seq = 2L)

    val saved =
      harness().use { h ->
        h.open()
        h.processElement2(StreamRecord(beforeCheckpoint))
        h.prepareSnapshotPreBarrier(1)
        val pending =
          h.operator.snapshotState(
            1,
            barTime.toEpochMilli(),
            CheckpointOptions.forCheckpointWithDefaultLocation(),
            MemCheckpointStreamFactory(1024 * 1024),
          )
        h.processElement2(StreamRecord(afterCheckpoint))
        h.processElement1(StreamRecord(bar(barTime = barTime, seq = 1L)))
        assertEquals(
          141.00,
          assertNotNull(
            h
              .extractOutputValues()
              .single()
              .payload.imbalance,
          ).bid_px,
        )
        OperatorSnapshotFinalizer.create(pending).jobManagerOwnedState
      }

    harness().use { restored ->
      restored.initializeState(saved)
      restored.open()
      restored.processElement1(StreamRecord(bar(barTime = barTime, seq = 1L)))
      assertEquals(
        140.00,
        assertNotNull(
          restored
            .extractOutputValues()
            .single()
            .payload.imbalance,
        ).bid_px,
      )
    }
  }

  @Test
  fun `high-rate stream enforces bounded retention overnight reset and symbol isolation`() {
    val cfg = config(quoteStaleAfterMs = 0L)
    val retentionSeconds = quoteHistoryRetentionSeconds(cfg)
    assertTrue(retentionSeconds < MAX_QUOTE_HISTORY_BUCKETS)

    harness(cfg).use { h ->
      h.open()
      for (index in 0..20_000) {
        val ts = start.plusMillis(index * 10L)
        h.processElement2(StreamRecord(quote(eventTs = ts, bid = 100.0 + index / 10_000.0, symbol = "NVDA", seq = index.toLong())))
        if (index % 10 == 0) {
          h.processElement2(StreamRecord(quote(eventTs = ts, bid = 200.0 + index / 10_000.0, symbol = "AAPL", seq = index.toLong())))
        }
      }

      val maxSec = start.plusSeconds(200)
      val retainedSec = maxSec.minusSeconds(retentionSeconds - 20)
      val evictedSec = maxSec.minusSeconds(retentionSeconds + 10)

      h.processElement1(StreamRecord(bar(barTime = evictedSec, symbol = "NVDA", seq = 1L)))
      h.processElement1(StreamRecord(bar(barTime = retainedSec, symbol = "NVDA", seq = 2L)))
      h.processElement1(StreamRecord(bar(barTime = maxSec, symbol = "NVDA", seq = 3L)))
      h.processElement1(StreamRecord(bar(barTime = retainedSec, symbol = "AAPL", seq = 4L)))

      val nvdaByTs =
        h
          .extractOutputValues()
          .filter { it.symbol == "NVDA" }
          .groupBy { it.eventTs }
          .mapValues { (_, values) -> values.last().payload.imbalance }
      assertEquals(102.0, assertNotNull(nvdaByTs[maxSec]).bid_px)
      assertEquals(100.0 + (200 - (retentionSeconds - 20)) / 100.0, assertNotNull(nvdaByTs[retainedSec]).bid_px)
      assertNull(nvdaByTs[evictedSec])

      val aaplImbalance =
        assertNotNull(
          h
            .extractOutputValues()
            .last { it.symbol == "AAPL" }
            .payload.imbalance,
        )
      assertEquals(200.0 + (200 - (retentionSeconds - 20)) / 100.0, aaplImbalance.bid_px)

      val nextDay = start.plusSeconds(86_400)
      h.processElement2(StreamRecord(quote(eventTs = nextDay, bid = 155.00, symbol = "NVDA", seq = 30_000L)))
      h.processElement1(StreamRecord(bar(barTime = nextDay, symbol = "NVDA", seq = 5L)))
      assertEquals(
        155.00,
        assertNotNull(
          h
            .extractOutputValues()
            .last()
            .payload.imbalance,
        ).bid_px,
      )
    }
  }

  @Test
  fun `new quote state types support kryo copy and operator remains serializable`() {
    val serializer = KryoSerializer(IndexedQuoteState::class.java, SerializerConfigImpl())
    val entry =
      IndexedQuoteState(
        eventTs = start,
        payload = QuotePayload(bp = 100.0, bs = 10.0, ap = 100.02, `as` = 12.0, t = start),
        sourcePriority = 2,
        seq = 7L,
        ingestTs = start.plusMillis(1),
      )
    val entryCopy = serializer.copy(entry)
    assertEquals(entry, entryCopy)
    assertTrue(entry !== entryCopy)

    val boundsSerializer = KryoSerializer(QuoteHistoryBounds::class.java, SerializerConfigImpl())
    val bounds = QuoteHistoryBounds(minBucketSec = 10L, maxBucketSec = 25L)
    val boundsCopy = boundsSerializer.copy(bounds)
    assertEquals(bounds, boundsCopy)
    assertTrue(bounds !== boundsCopy)

    val fn = TaSignalsFunction(config(), Duration.ofSeconds(1), SignalBarTimestampAnchor.END, true)
    val baos = ByteArrayOutputStream()
    ObjectOutputStream(baos).use { it.writeObject(fn) }
    assertTrue(baos.size() > 0)
  }
}
