package ai.proompteng.dorvud.webull

import ai.proompteng.dorvud.platform.WEBULL_BARS_PATH
import ai.proompteng.dorvud.platform.WEBULL_INSTRUMENTS_PATH
import ai.proompteng.dorvud.platform.WebullSource
import ai.proompteng.dorvud.platform.decodeWebullCapture
import ai.proompteng.dorvud.platform.webullCapture
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.apache.kafka.clients.producer.Callback
import org.apache.kafka.clients.producer.MockProducer
import org.apache.kafka.clients.producer.ProducerRecord
import org.apache.kafka.clients.producer.RecordMetadata
import org.apache.kafka.common.serialization.StringSerializer
import java.io.ByteArrayOutputStream
import java.time.Instant
import java.util.Collections
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class WebullPublisherTest {
  private fun pbVarint(
    out: ByteArrayOutputStream,
    value: Int,
  ) {
    var remaining = value
    while (remaining >= 0x80) {
      out.write((remaining and 0x7f) or 0x80)
      remaining = remaining ushr 7
    }
    out.write(remaining)
  }

  private fun pbBytes(
    fieldNumber: Int,
    payload: ByteArray,
  ): ByteArray =
    ByteArrayOutputStream()
      .apply {
        pbVarint(this, (fieldNumber shl 3) or 2)
        pbVarint(this, payload.size)
        write(payload)
      }.toByteArray()

  private fun pbString(
    fieldNumber: Int,
    value: String,
  ): ByteArray = pbBytes(fieldNumber, value.toByteArray())

  private fun mqttTickCapture(
    symbol: String,
    timestampMs: String = "1793610298520",
  ) = webullCapture(
    WebullSource.Mqtt(UUID.randomUUID().toString(), "tick"),
    ByteArrayOutputStream()
      .apply {
        val basic =
          ByteArrayOutputStream()
            .apply {
              write(pbString(1, symbol))
              write(pbString(2, "inst-$symbol"))
              write(pbString(3, timestampMs))
              write(pbString(4, "RTH"))
            }.toByteArray()
        write(pbBytes(1, basic))
        write(pbString(2, "10:00:00"))
        write(pbString(3, "100.50"))
        write(pbString(4, "25"))
        write(pbString(5, "B"))
      }.toByteArray(),
  )

  private fun barBatchCapture(
    symbols: List<String>,
    cutoff: Instant = Instant.parse("2026-11-05T14:32:00Z"),
  ): ai.proompteng.dorvud.platform.WebullCapture {
    val quotedSymbols = symbols.joinToString(",") { "\"$it\"" }
    val requestBody =
      """{"symbols":[$quotedSymbols],"category":"US_STOCK","timespan":"M1","count":"5",""" +
        """"real_time_required":true,"trading_sessions":"PRE,RTH,ATH",""" +
        """"start_time":${cutoff.minusSeconds(300).toEpochMilli()},"end_time":${cutoff.toEpochMilli() - 1}}"""
    val groups =
      symbols.joinToString(",") { sym ->
        """{"symbol":"$sym","delay_minutes":"0","result":[{"time":"2026-11-05T14:31:00.000+0000",""" +
          """"trading_session":"RTH","open":"100","high":"101","low":"99","close":"100.5","volume":"1000"}]}"""
      }
    return webullCapture(
      WebullSource.Http(
        endpoint = WEBULL_BARS_PATH,
        requestedSymbols = symbols,
        requestBody = requestBody,
      ),
      """{"result":[$groups]}""".toByteArray(),
      cutoff.plusSeconds(1),
    )
  }

  @Test
  fun `the eighteenth capture waits for acknowledgement instead of enlarging the buffer`() =
    runBlocking {
      val producer = MockProducer<String, String>(false, null, StringSerializer(), StringSerializer())
      val progress = WebullProgress()
      val input = WebullPublisher("webull-test", producer, progress)
      val publisher = launch { input.publish() }
      try {
        repeat(17) { input.enqueue(webullCapture(WebullSource.Collector("coverage"), "{}".toByteArray())) }
        withTimeout(5_000) { while (producer.history().size < 17) delay(10) }
        val eighteenth = async { input.enqueue(webullCapture(WebullSource.Collector("coverage"), "{}".toByteArray())) }
        delay(50)
        assertFalse(eighteenth.isCompleted)
        assertEquals(17L, progress.received.get())
        producer.completeNext()
        withTimeout(5_000) { eighteenth.await() }
        withTimeout(5_000) { while (producer.history().size < 18) delay(10) }
        repeat(17) { producer.completeNext() }
        input.close()
        withTimeout(5_000) { publisher.join() }
        assertEquals(18L, progress.acknowledged.get())
      } finally {
        input.close()
        publisher.cancelAndJoin()
        producer.close()
      }
    }

  @Test
  fun `an independent acknowledged capture advances while another partition waits`() =
    runBlocking {
      val callbacks = Collections.synchronizedList(mutableListOf<Callback>())
      val producer =
        object : MockProducer<String, String>(false, null, StringSerializer(), StringSerializer()) {
          override fun send(
            record: ProducerRecord<String, String>,
            callback: Callback,
          ): Future<RecordMetadata> {
            callbacks += callback
            return super.send(record, callback)
          }
        }
      val progress = WebullProgress()
      val input = WebullPublisher("webull-test", producer, progress)
      val publisher = launch { input.publish() }
      try {
        repeat(2) { input.enqueue(webullCapture(WebullSource.Collector("coverage"), "{}".toByteArray())) }
        withTimeout(5_000) { while (callbacks.size < 2) delay(10) }
        callbacks[1].onCompletion(null, null)
        withTimeout(5_000) { while (progress.acknowledged.get() != 1L) delay(10) }
        callbacks[0].onCompletion(null, null)
        input.close()
        withTimeout(5_000) { publisher.join() }
        assertEquals(2L, progress.acknowledged.get())
      } finally {
        input.close()
        publisher.cancelAndJoin()
        producer.close()
      }
    }

  @Test
  fun `cancelled enqueue returns its capacity and does not count an undelivered capture`() =
    runBlocking {
      val producer = MockProducer<String, String>(true, null, StringSerializer(), StringSerializer())
      val progress = WebullProgress()
      val input = WebullPublisher("webull-test", producer, progress)
      repeat(16) { input.enqueue(webullCapture(WebullSource.Collector("coverage"), "{}".toByteArray())) }
      assertNull(withTimeoutOrNull(50) { input.enqueue(webullCapture(WebullSource.Collector("coverage"), "{}".toByteArray())) })
      assertEquals(16L, progress.received.get())
      val publisher = launch { input.publish() }
      try {
        input.enqueue(webullCapture(WebullSource.Collector("coverage"), "{}".toByteArray()))
        input.close()
        withTimeout(5_000) { publisher.join() }
        assertEquals(17L, progress.acknowledged.get())
      } finally {
        input.close()
        publisher.cancelAndJoin()
        producer.close()
      }
    }

  @Test
  fun `failed acknowledgement retries the identical capture and only counts success once`() =
    runBlocking {
      val producer = MockProducer<String, String>(false, null, StringSerializer(), StringSerializer())
      val progress = WebullProgress()
      val input = WebullPublisher("webull-test", producer, progress)
      val publisher = launch { input.publish() }
      try {
        input.enqueue(webullCapture(WebullSource.Collector("coverage"), "{}".toByteArray()))
        withTimeout(5_000) { while (producer.history().size < 1) delay(10) }
        producer.errorNext(IllegalStateException("broker rejected the attempt"))
        withTimeout(7_000) { while (producer.history().size < 2) delay(10) }
        assertEquals(producer.history()[0].value(), producer.history()[1].value())
        assertEquals(0L, progress.acknowledged.get())
        producer.completeNext()
        input.close()
        withTimeout(5_000) { publisher.join() }
        assertEquals(1L, progress.acknowledged.get())
        assertEquals(1L, progress.kafkaFailures.get())
      } finally {
        input.close()
        publisher.cancelAndJoin()
        producer.close()
      }
    }

  @Test
  fun `all bounded captures reach Kafka before delayed broker acknowledgements`() =
    runBlocking {
      val producer = MockProducer<String, String>(false, null, StringSerializer(), StringSerializer())
      val progress = WebullProgress()
      val input = WebullPublisher("webull-test", producer, progress)
      val captures = (0 until 17).map { webullCapture(WebullSource.Collector("coverage"), "{}".toByteArray()) }
      val publisher = launch { input.publish() }
      try {
        captures.forEach { input.enqueue(it) }
        withTimeout(5_000) {
          while (producer.history().size < 17) delay(10)
        }
        assertEquals(17, producer.history().size, "one slow acknowledgement must not serialize every following send")
        assertEquals(0L, progress.acknowledged.get())
        repeat(17) { producer.completeNext() }
        input.close()
        withTimeout(5_000) { publisher.join() }
        assertEquals(17L, progress.acknowledged.get())
      } finally {
        input.close()
        publisher.cancelAndJoin()
        producer.close()
      }
    }

  @Test
  fun `dual-publishes priority bars, MQTT observations, and relevant gaps while keeping raw archive intact`() =
    runBlocking {
      val producer = MockProducer<String, String>(true, null, StringSerializer(), StringSerializer())
      val progress = WebullProgress()
      val rawTopic = "dorvud.webull.raw.v1"
      val priorityTopic = "dorvud.webull.priority.v1"
      val input = WebullPublisher(rawTopic, producer, progress, priorityTopic, setOf("AAPL", "SPY"))
      val publisher = launch { input.publish() }
      try {
        input.enqueue(mqttTickCapture("AAPL"))
        input.enqueue(mqttTickCapture("ZZZZ"))
        input.enqueue(barBatchCapture(listOf("ZZZZ", "SPY")))
        input.enqueue(barBatchCapture(listOf("ZZZZ", "YYYY")))
        input.enqueue(webullCapture(WebullSource.Http(WEBULL_INSTRUMENTS_PATH, emptyList()), """{"data":[]}""".toByteArray()))
        input.enqueue(webullCapture(WebullSource.Collector("coverage"), "{}".toByteArray()))
        input.enqueue(webullCapture(WebullSource.Collector("gap"), """{"channel":"mqtt","reason":"connection_closed"}""".toByteArray()))
        input.enqueue(webullCapture(WebullSource.Collector("gap"), """{"channel":"bars","symbols":["AAPL"]}""".toByteArray()))
        input.enqueue(webullCapture(WebullSource.Collector("gap"), """{"channel":"bars","symbols":["ZZZZ"]}""".toByteArray()))
        val instrumentsGap =
          webullCapture(
            WebullSource.Collector("gap"),
            """{"channel":"instruments","errorClass":"IOException"}""".toByteArray(),
          )
        input.enqueue(instrumentsGap)
        input.close()
        withTimeout(5_000) { publisher.join() }

        val rawRecords = producer.history().filter { it.topic() == rawTopic }
        val priorityRecords = producer.history().filter { it.topic() == priorityTopic }
        assertEquals(10, rawRecords.size)
        assertEquals(10L, progress.acknowledged.get())
        // Ordinary collector MQTT gap fans out per priority symbol; bars and bar gap use key "bars".
        assertEquals(5, priorityRecords.size)
        assertEquals(listOf("AAPL", "bars", "AAPL", "SPY", "bars"), priorityRecords.map { it.key() })
        // Native payload JSON matches raw archive byte-for-byte for ticks, bars, and bar gaps.
        assertEquals(rawRecords[0].value(), priorityRecords[0].value())
        assertEquals(rawRecords[2].value(), priorityRecords[1].value())
        assertEquals(rawRecords[7].value(), priorityRecords[4].value())
        val aaplMqttGap = parseGapJson(priorityRecords[2])
        val spyMqttGap = parseGapJson(priorityRecords[3])
        assertEquals("mqtt", aaplMqttGap["channel"]?.jsonPrimitive?.content)
        assertEquals("connection_closed", aaplMqttGap["reason"]?.jsonPrimitive?.content)
        assertEquals(listOf("AAPL"), aaplMqttGap["symbols"]?.jsonArray?.map { it.jsonPrimitive.content })
        assertEquals("mqtt", spyMqttGap["channel"]?.jsonPrimitive?.content)
        assertEquals("connection_closed", spyMqttGap["reason"]?.jsonPrimitive?.content)
        assertEquals(listOf("SPY"), spyMqttGap["symbols"]?.jsonArray?.map { it.jsonPrimitive.content })
      } finally {
        input.close()
        publisher.cancelAndJoin()
        producer.close()
      }
    }

  @Test
  fun `priority topic failure retries only the priority record without duplicating raw archive`() =
    runBlocking {
      val producer = MockProducer<String, String>(false, null, StringSerializer(), StringSerializer())
      val progress = WebullProgress()
      val rawTopic = "dorvud.webull.raw.v1"
      val priorityTopic = "dorvud.webull.priority.v1"
      val input =
        WebullPublisher(
          topic = rawTopic,
          producer = producer,
          progress = progress,
          priorityTopic = priorityTopic,
          prioritySymbols = setOf("AAPL"),
          retryDelayMs = 50L,
        )
      val publisher = launch { input.publish() }
      try {
        input.enqueue(mqttTickCapture("AAPL"))
        withTimeout(5_000) { while (producer.history().size < 2) delay(10) }
        // Raw topic succeeds, priority topic fails once then succeeds on retry.
        producer.completeNext()
        withTimeout(5_000) { while (progress.acknowledged.get() != 1L) delay(10) }
        assertEquals(0L, progress.priorityAcknowledged.get())
        producer.errorNext(IllegalStateException("priority partition unavailable"))
        withTimeout(5_000) { while (producer.history().size < 3) delay(10) }
        assertEquals(1, producer.history().count { it.topic() == rawTopic })
        assertEquals(2, producer.history().count { it.topic() == priorityTopic })
        assertEquals(1L, progress.acknowledged.get())
        assertEquals(0L, progress.priorityAcknowledged.get())
        producer.completeNext()
        input.close()
        withTimeout(5_000) { publisher.join() }
        assertEquals(1L, progress.acknowledged.get())
        assertEquals(1L, progress.priorityAcknowledged.get())
        assertEquals(0L, progress.kafkaFailures.get())
        assertEquals(1L, progress.priorityKafkaFailures.get())
      } finally {
        input.close()
        publisher.cancelAndJoin()
        producer.close()
      }
    }

  private fun malformedMqttTickCapture(symbol: String) =
    webullCapture(
      WebullSource.Mqtt(UUID.randomUUID().toString(), "tick"),
      ByteArrayOutputStream()
        .apply {
          val basic =
            ByteArrayOutputStream()
              .apply {
                write(pbString(1, symbol))
                write(pbString(2, "inst-$symbol"))
                write(pbString(3, "1793610298520"))
                write(pbString(4, "RTH"))
              }.toByteArray()
          write(pbBytes(1, basic))
          // Missing trade clock (field 2) and invalid decimal price (field 3).
          write(pbString(3, "not-a-decimal"))
          write(pbString(4, "25"))
        }.toByteArray(),
    )

  private fun malformedMqttQuoteCapture(symbol: String) =
    webullCapture(
      WebullSource.Mqtt(UUID.randomUUID().toString(), "quote"),
      ByteArrayOutputStream()
        .apply {
          val basic =
            ByteArrayOutputStream()
              .apply {
                write(pbString(1, symbol))
                write(pbString(2, "inst-$symbol"))
                write(pbString(3, "1793610298520"))
                write(pbString(4, "RTH"))
              }.toByteArray()
          write(pbBytes(1, basic))
          val badLevel =
            ByteArrayOutputStream()
              .apply {
                write(pbString(1, "invalid"))
                write(pbString(2, "10"))
              }.toByteArray()
          write(pbBytes(2, badLevel))
        }.toByteArray(),
    )

  private fun malformedBarBatchCapture(symbols: List<String>) =
    webullCapture(
      WebullSource.Http(
        endpoint = WEBULL_BARS_PATH,
        requestedSymbols = symbols,
        requestBody = """{"bad":true}""",
      ),
      """{"result":[]}""".toByteArray(),
    )

  private fun parseGapJson(record: ProducerRecord<String, String>) =
    Json.parseToJsonElement(decodeWebullCapture(record.value()).bytes().decodeToString()).jsonObject

  @Test
  fun `stalled priority topic keeps raw ingestion independent and emits ordered overflow gaps on recovery`() =
    runBlocking {
      val rawProducer = MockProducer<String, String>(true, null, StringSerializer(), StringSerializer())
      val priorityProducer = MockProducer<String, String>(false, null, StringSerializer(), StringSerializer())
      val progress = WebullProgress()
      val rawTopic = "dorvud.webull.raw.v1"
      val priorityTopic = "dorvud.webull.priority.v1"
      val input =
        WebullPublisher(
          topic = rawTopic,
          producer = rawProducer,
          progress = progress,
          priorityTopic = priorityTopic,
          prioritySymbols = setOf("AAPL", "SPY"),
          priorityProducer = priorityProducer,
          priorityQueueCapacity = 3,
          retryDelayMs = 50L,
        )
      val publisher = launch { input.publish() }
      try {
        // First priority capture stalls on priorityProducer while >17 captures flow through raw.
        val firstTick = mqttTickCapture("AAPL")
        val queuedTick = mqttTickCapture("SPY")
        val queuedBar = barBatchCapture(listOf("AAPL"))
        val queuedMqtt2 = mqttTickCapture("AAPL")
        input.enqueue(firstTick)
        withTimeout(5_000) { while (priorityProducer.history().size < 1) delay(10) }

        input.enqueue(queuedTick)
        input.enqueue(queuedBar)
        input.enqueue(queuedMqtt2)

        // Overflow priority queue with mixed MQTT ticks, bar batches, and raw-only records.
        repeat(10) {
          input.enqueue(mqttTickCapture("AAPL"))
          input.enqueue(barBatchCapture(listOf("SPY")))
          input.enqueue(mqttTickCapture("ZZZZ"))
        }

        // All 34 raw captures complete and acknowledge immediately despite stalled priority topic.
        withTimeout(5_000) { while (progress.acknowledged.get() < 34L) delay(10) }
        assertEquals(34, rawProducer.history().size)
        assertEquals(1, priorityProducer.history().size)
        assertEquals(20L, progress.priorityDropped.get())
        assertEquals(0L, progress.priorityAcknowledged.get())

        // Recover priority topic: drain existing items + synthetic overflow gaps.
        val expectedPreOverflowIds = listOf(firstTick, queuedTick, queuedBar, queuedMqtt2).map { it.captureId }
        val deliveredAfterRecovery = mutableListOf<ProducerRecord<String, String>>()
        priorityProducer.completeNext()
        withTimeout(5_000) { while (progress.priorityAcknowledged.get() < 1L) delay(10) }

        // Drain the 3 pre-overflow items plus one control bars gap and per-symbol mqtt gaps (bars x1, mqtt x2).
        while (progress.priorityAcknowledged.get() < 7L) {
          val expectedAck = progress.priorityAcknowledged.get() + 1L
          withTimeout(5_000) { while (priorityProducer.history().size < expectedAck.toInt()) delay(10) }
          priorityProducer.completeNext()
          withTimeout(5_000) { while (progress.priorityAcknowledged.get() < expectedAck) delay(10) }
        }

        // Post-recovery bar and MQTT captures follow strictly after their partition-local overflow gaps.
        val recoveryBar = barBatchCapture(listOf("AAPL", "SPY"))
        val recoveryTick = mqttTickCapture("AAPL")
        input.enqueue(recoveryBar)
        input.enqueue(recoveryTick)
        withTimeout(5_000) { while (priorityProducer.history().size < 8) delay(10) }
        priorityProducer.completeNext()
        withTimeout(5_000) { while (priorityProducer.history().size < 9) delay(10) }
        priorityProducer.completeNext()

        input.close()
        withTimeout(5_000) { publisher.join() }

        deliveredAfterRecovery += priorityProducer.history()
        assertEquals(9, deliveredAfterRecovery.size)
        assertEquals(
          expectedPreOverflowIds,
          deliveredAfterRecovery.take(4).map { decodeWebullCapture(it.value()).captureId },
        )
        // All bar batches and the single bar overflow gap share key "bars"; MQTT gaps stay per-symbol.
        assertEquals(listOf("AAPL", "SPY", "bars", "AAPL"), deliveredAfterRecovery.take(4).map { it.key() })
        assertEquals(listOf("bars", "AAPL", "SPY"), deliveredAfterRecovery.subList(4, 7).map { it.key() })
        val barsGap = parseGapJson(deliveredAfterRecovery[4])
        val mqttGapAapl = parseGapJson(deliveredAfterRecovery[5])
        val mqttGapSpy = parseGapJson(deliveredAfterRecovery[6])
        assertEquals("bars", barsGap["channel"]?.jsonPrimitive?.content)
        assertEquals("priority_buffer_overflow", barsGap["reason"]?.jsonPrimitive?.content)
        assertEquals("priority_topic", barsGap["scope"]?.jsonPrimitive?.content)
        assertEquals(10L, barsGap["droppedCaptures"]?.jsonPrimitive?.long)
        assertEquals(listOf("AAPL", "SPY"), barsGap["symbols"]?.jsonArray?.map { it.jsonPrimitive.content })
        assertEquals("mqtt", mqttGapAapl["channel"]?.jsonPrimitive?.content)
        assertEquals("priority_buffer_overflow", mqttGapAapl["reason"]?.jsonPrimitive?.content)
        assertEquals("priority_topic", mqttGapAapl["scope"]?.jsonPrimitive?.content)
        assertEquals(10L, mqttGapAapl["droppedCaptures"]?.jsonPrimitive?.long)
        assertEquals(listOf("AAPL"), mqttGapAapl["symbols"]?.jsonArray?.map { it.jsonPrimitive.content })
        assertEquals("mqtt", mqttGapSpy["channel"]?.jsonPrimitive?.content)
        assertEquals("priority_buffer_overflow", mqttGapSpy["reason"]?.jsonPrimitive?.content)
        assertEquals("priority_topic", mqttGapSpy["scope"]?.jsonPrimitive?.content)
        assertEquals(10L, mqttGapSpy["droppedCaptures"]?.jsonPrimitive?.long)
        assertEquals(listOf("SPY"), mqttGapSpy["symbols"]?.jsonArray?.map { it.jsonPrimitive.content })
        assertEquals("bars", deliveredAfterRecovery[7].key())
        assertEquals(recoveryBar.captureId, decodeWebullCapture(deliveredAfterRecovery[7].value()).captureId)
        assertEquals("AAPL", deliveredAfterRecovery[8].key())
        assertEquals(recoveryTick.captureId, decodeWebullCapture(deliveredAfterRecovery[8].value()).captureId)
        assertEquals(3L, progress.priorityOverflowGaps.get())
        assertEquals(9L, progress.priorityAcknowledged.get())
        assertEquals(36L, progress.acknowledged.get())
      } finally {
        input.close()
        publisher.cancelAndJoin()
        rawProducer.close()
        priorityProducer.close()
      }
    }

  @Test
  fun `blocking priority producer send does not stall raw publication loop`() =
    runBlocking {
      val rawProducer = MockProducer<String, String>(true, null, StringSerializer(), StringSerializer())
      val priorityEntered = CountDownLatch(1)
      val releasePriority = CountDownLatch(1)
      val priorityProducer =
        object : MockProducer<String, String>(true, null, StringSerializer(), StringSerializer()) {
          override fun send(
            record: ProducerRecord<String, String>,
            callback: Callback,
          ): Future<RecordMetadata> {
            priorityEntered.countDown()
            releasePriority.await(5, TimeUnit.SECONDS)
            return super.send(record, callback)
          }
        }
      val progress = WebullProgress()
      val input =
        WebullPublisher(
          topic = "dorvud.webull.raw.v1",
          producer = rawProducer,
          progress = progress,
          priorityTopic = "dorvud.webull.priority.v1",
          prioritySymbols = setOf("AAPL"),
          priorityProducer = priorityProducer,
          priorityQueueCapacity = 8,
        )
      val publisher = launch { input.publish() }
      try {
        repeat(25) { input.enqueue(mqttTickCapture("AAPL")) }
        assertTrue(priorityEntered.await(5, TimeUnit.SECONDS))
        // All 25 raw captures complete and ack while priorityProducer.send() is still blocked.
        withTimeout(5_000) { while (progress.acknowledged.get() < 25L) delay(10) }
        assertEquals(25, rawProducer.history().size)
        assertEquals(0L, progress.priorityAcknowledged.get())

        releasePriority.countDown()
        input.close()
        withTimeout(5_000) { publisher.join() }
        assertEquals(25L, progress.acknowledged.get())
        assertTrue(progress.priorityAcknowledged.get() + progress.priorityDropped.get() >= 25L)
      } finally {
        releasePriority.countDown()
        input.close()
        publisher.cancelAndJoin()
        rawProducer.close()
        priorityProducer.close()
      }
    }

  @Test
  fun `priority retry preserves strict FIFO ordering for subsequent records and gaps`() =
    runBlocking {
      val rawProducer = MockProducer<String, String>(true, null, StringSerializer(), StringSerializer())
      val priorityProducer = MockProducer<String, String>(false, null, StringSerializer(), StringSerializer())
      val progress = WebullProgress()
      val input =
        WebullPublisher(
          topic = "dorvud.webull.raw.v1",
          producer = rawProducer,
          progress = progress,
          priorityTopic = "dorvud.webull.priority.v1",
          prioritySymbols = setOf("AAPL"),
          priorityProducer = priorityProducer,
          retryDelayMs = 50L,
        )
      val publisher = launch { input.publish() }
      try {
        val tick1 = mqttTickCapture("AAPL")
        val tick2 = mqttTickCapture("AAPL")
        val gap = webullCapture(WebullSource.Collector("gap"), """{"channel":"mqtt","reason":"reset"}""".toByteArray())
        input.enqueue(tick1)
        input.enqueue(tick2)
        input.enqueue(gap)

        withTimeout(5_000) { while (priorityProducer.history().size < 1) delay(10) }
        assertEquals(1, priorityProducer.history().size)
        priorityProducer.errorNext(IllegalStateException("temporary failure"))
        withTimeout(5_000) { while (priorityProducer.history().size < 2) delay(10) }
        // Tick 2 and gap must not overtake tick 1 retry.
        assertEquals(2, priorityProducer.history().size)
        assertEquals(
          listOf(tick1.captureId, tick1.captureId),
          priorityProducer.history().map { decodeWebullCapture(it.value()).captureId },
        )
        priorityProducer.completeNext()

        withTimeout(5_000) { while (priorityProducer.history().size < 3) delay(10) }
        priorityProducer.completeNext()
        withTimeout(5_000) { while (priorityProducer.history().size < 4) delay(10) }
        priorityProducer.completeNext()

        input.close()
        withTimeout(5_000) { publisher.join() }

        assertEquals(4, priorityProducer.history().size)
        assertEquals(
          listOf(tick1.captureId, tick1.captureId, tick2.captureId),
          priorityProducer.history().take(3).map { decodeWebullCapture(it.value()).captureId },
        )
        assertEquals("AAPL", priorityProducer.history()[3].key())
        val emittedGap = parseGapJson(priorityProducer.history()[3])
        assertEquals("mqtt", emittedGap["channel"]?.jsonPrimitive?.content)
        assertEquals("reset", emittedGap["reason"]?.jsonPrimitive?.content)
        assertEquals(listOf("AAPL"), emittedGap["symbols"]?.jsonArray?.map { it.jsonPrimitive.content })
        assertEquals(3L, progress.priorityAcknowledged.get())
        assertEquals(1L, progress.priorityKafkaFailures.get())
      } finally {
        input.close()
        publisher.cancelAndJoin()
        rawProducer.close()
        priorityProducer.close()
      }
    }

  @Test
  fun `malformed captures retain fail-closed signaling on priority stream while provably non-priority malformed captures are omitted`() =
    runBlocking {
      val producer = MockProducer<String, String>(true, null, StringSerializer(), StringSerializer())
      val progress = WebullProgress()
      val rawTopic = "dorvud.webull.raw.v1"
      val priorityTopic = "dorvud.webull.priority.v1"
      val input = WebullPublisher(rawTopic, producer, progress, priorityTopic, setOf("AAPL", "SPY"))
      val publisher = launch { input.publish() }
      try {
        val malformedPriorityTick = malformedMqttTickCapture("AAPL")
        val malformedPriorityQuote = malformedMqttQuoteCapture("SPY")
        val malformedNonPriorityTick = malformedMqttTickCapture("ZZZZ")
        val corruptMqttTick = webullCapture(WebullSource.Mqtt(UUID.randomUUID().toString(), "tick"), byteArrayOf(0x12, 0x05, 0x01))
        val malformedPriorityBars = malformedBarBatchCapture(listOf("ZZZZ", "AAPL"))
        val malformedEmptyBars = malformedBarBatchCapture(emptyList())
        val malformedNonPriorityBars = malformedBarBatchCapture(listOf("ZZZZ", "YYYY"))
        val malformedGapNoChannel = webullCapture(WebullSource.Collector("gap"), """{"reason":"unknown"}""".toByteArray())
        val malformedGapBadSymbols = webullCapture(WebullSource.Collector("gap"), """{"channel":"bars","symbols":[123]}""".toByteArray())
        val validNonPriorityGap = webullCapture(WebullSource.Collector("gap"), """{"channel":"bars","symbols":["ZZZZ"]}""".toByteArray())

        val all =
          listOf(
            malformedPriorityTick,
            malformedPriorityQuote,
            malformedNonPriorityTick,
            corruptMqttTick,
            malformedPriorityBars,
            malformedEmptyBars,
            malformedNonPriorityBars,
            malformedGapNoChannel,
            malformedGapBadSymbols,
            validNonPriorityGap,
          )
        all.forEach { input.enqueue(it) }
        input.close()
        withTimeout(5_000) { publisher.join() }

        val rawRecords = producer.history().filter { it.topic() == rawTopic }
        val priorityRecords = producer.history().filter { it.topic() == priorityTopic }
        assertEquals(all.size, rawRecords.size)
        assertEquals(12, priorityRecords.size)
        assertTrue(priorityRecords.none { it.key() == "control" })
        assertEquals(
          listOf(
            malformedPriorityTick.captureId to "AAPL",
            malformedPriorityQuote.captureId to "SPY",
          ),
          priorityRecords.take(2).map { decodeWebullCapture(it.value()).captureId to it.key() },
        )
        // Unscopable corrupt MQTT capture fans out per-symbol MQTT gap markers on priority symbol keys.
        assertEquals(listOf("AAPL", "SPY"), priorityRecords.subList(2, 4).map { it.key() })
        val corruptAaplGap = parseGapJson(priorityRecords[2])
        val corruptSpyGap = parseGapJson(priorityRecords[3])
        val corruptSessionId = (corruptMqttTick.source as WebullSource.Mqtt).sessionId
        assertEquals("mqtt", corruptAaplGap["channel"]?.jsonPrimitive?.content)
        assertEquals("malformed_mqtt_capture", corruptAaplGap["reason"]?.jsonPrimitive?.content)
        assertEquals(corruptSessionId, corruptAaplGap["sessionId"]?.jsonPrimitive?.content)
        assertEquals(listOf("AAPL"), corruptAaplGap["symbols"]?.jsonArray?.map { it.jsonPrimitive.content })
        assertEquals("mqtt", corruptSpyGap["channel"]?.jsonPrimitive?.content)
        assertEquals("malformed_mqtt_capture", corruptSpyGap["reason"]?.jsonPrimitive?.content)
        assertEquals(corruptSessionId, corruptSpyGap["sessionId"]?.jsonPrimitive?.content)
        assertEquals(listOf("SPY"), corruptSpyGap["symbols"]?.jsonArray?.map { it.jsonPrimitive.content })
        assertEquals(
          listOf(
            malformedPriorityBars.captureId to "bars",
            malformedEmptyBars.captureId to "bars",
          ),
          priorityRecords.subList(4, 6).map { decodeWebullCapture(it.value()).captureId to it.key() },
        )
        // Each malformed collector gap (PriorityLossScope.BOTH) emits a "bars" gap + per-symbol "mqtt" gaps.
        assertEquals(
          listOf("bars", "AAPL", "SPY", "bars", "AAPL", "SPY"),
          priorityRecords.drop(6).map { it.key() },
        )
        for (offset in listOf(6, 9)) {
          val barsGap = parseGapJson(priorityRecords[offset])
          assertEquals("bars", barsGap["channel"]?.jsonPrimitive?.content)
          assertEquals("malformed_collector_gap", barsGap["reason"]?.jsonPrimitive?.content)
          assertEquals(listOf("AAPL", "SPY"), barsGap["symbols"]?.jsonArray?.map { it.jsonPrimitive.content })
          val aaplGap = parseGapJson(priorityRecords[offset + 1])
          assertEquals("mqtt", aaplGap["channel"]?.jsonPrimitive?.content)
          assertEquals("malformed_collector_gap", aaplGap["reason"]?.jsonPrimitive?.content)
          assertEquals(listOf("AAPL"), aaplGap["symbols"]?.jsonArray?.map { it.jsonPrimitive.content })
          val spyGap = parseGapJson(priorityRecords[offset + 2])
          assertEquals("mqtt", spyGap["channel"]?.jsonPrimitive?.content)
          assertEquals("malformed_collector_gap", spyGap["reason"]?.jsonPrimitive?.content)
          assertEquals(listOf("SPY"), spyGap["symbols"]?.jsonArray?.map { it.jsonPrimitive.content })
        }
      } finally {
        input.close()
        publisher.cancelAndJoin()
        producer.close()
      }
    }

  @Test
  fun `dropping a malformed gap during priority overflow emits synthetic gaps for both channels on recovery`() =
    runBlocking {
      val rawProducer = MockProducer<String, String>(true, null, StringSerializer(), StringSerializer())
      val priorityProducer = MockProducer<String, String>(false, null, StringSerializer(), StringSerializer())
      val progress = WebullProgress()
      val input =
        WebullPublisher(
          topic = "dorvud.webull.raw.v1",
          producer = rawProducer,
          progress = progress,
          priorityTopic = "dorvud.webull.priority.v1",
          prioritySymbols = setOf("AAPL"),
          priorityProducer = priorityProducer,
          priorityQueueCapacity = 2,
          retryDelayMs = 50L,
        )
      val publisher = launch { input.publish() }
      try {
        val inFlight = mqttTickCapture("AAPL")
        val q1 = mqttTickCapture("AAPL")
        val q2 = mqttTickCapture("AAPL")
        val malformedGap = webullCapture(WebullSource.Collector("gap"), """{"reason":"corrupt_gap"}""".toByteArray())
        input.enqueue(inFlight)
        withTimeout(5_000) { while (priorityProducer.history().size < 1) delay(10) }
        input.enqueue(q1)
        input.enqueue(q2)
        // Queue is full; dropping this malformed gap must record loss for both bars and mqtt.
        input.enqueue(malformedGap)

        withTimeout(5_000) { while (progress.acknowledged.get() < 4L) delay(10) }
        assertEquals(1L, progress.priorityDropped.get())

        // Complete inFlight, q1, q2, then both synthetic overflow gaps.
        repeat(5) { idx ->
          withTimeout(5_000) { while (priorityProducer.history().size < idx + 1) delay(10) }
          priorityProducer.completeNext()
        }
        input.close()
        withTimeout(5_000) { publisher.join() }

        val history = priorityProducer.history()
        assertEquals(5, history.size)
        assertEquals(listOf("bars", "AAPL"), history.subList(3, 5).map { it.key() })
        val barsGap = parseGapJson(history[3])
        val mqttGap = parseGapJson(history[4])
        assertEquals("bars", barsGap["channel"]?.jsonPrimitive?.content)
        assertEquals("priority_buffer_overflow", barsGap["reason"]?.jsonPrimitive?.content)
        assertEquals(1L, barsGap["droppedCaptures"]?.jsonPrimitive?.long)
        assertEquals(listOf("AAPL"), barsGap["symbols"]?.jsonArray?.map { it.jsonPrimitive.content })
        assertEquals("mqtt", mqttGap["channel"]?.jsonPrimitive?.content)
        assertEquals("priority_buffer_overflow", mqttGap["reason"]?.jsonPrimitive?.content)
        assertEquals(1L, mqttGap["droppedCaptures"]?.jsonPrimitive?.long)
        assertEquals(listOf("AAPL"), mqttGap["symbols"]?.jsonArray?.map { it.jsonPrimitive.content })
        assertEquals(2L, progress.priorityOverflowGaps.get())
      } finally {
        input.close()
        publisher.cancelAndJoin()
        rawProducer.close()
        priorityProducer.close()
      }
    }

  @Test
  fun `shutdown drains raw captures and exits within timeout when priority topic is stalled`() =
    runBlocking {
      val rawProducer = MockProducer<String, String>(true, null, StringSerializer(), StringSerializer())
      val priorityProducer = MockProducer<String, String>(false, null, StringSerializer(), StringSerializer())
      val progress = WebullProgress()
      val input =
        WebullPublisher(
          topic = "dorvud.webull.raw.v1",
          producer = rawProducer,
          progress = progress,
          priorityTopic = "dorvud.webull.priority.v1",
          prioritySymbols = setOf("AAPL"),
          priorityProducer = priorityProducer,
          priorityQueueCapacity = 4,
          retryDelayMs = 50L,
          priorityShutdownDrainTimeoutMs = 150L,
        )
      val publisher = launch { input.publish() }
      try {
        repeat(3) { input.enqueue(mqttTickCapture("AAPL")) }
        withTimeout(5_000) { while (priorityProducer.history().size < 1) delay(10) }
        input.close()
        withTimeout(2_000) { publisher.join() }
        assertEquals(3L, progress.acknowledged.get())
        assertEquals(0L, progress.priorityAcknowledged.get())
        assertEquals(3L, progress.priorityDropped.get())
      } finally {
        input.close()
        publisher.cancelAndJoin()
        rawProducer.close()
        priorityProducer.close()
      }
    }

  @Test
  fun `live MQTT ticks arriving while a 22-symbol gap wave drains buffer behind the barrier without livelock`() =
    runBlocking {
      val rawProducer = MockProducer<String, String>(true, null, StringSerializer(), StringSerializer())
      val priorityProducer = MockProducer<String, String>(false, null, StringSerializer(), StringSerializer())
      val progress = WebullProgress()
      val symbols22 = (1..22).map { "S${it.toString().padStart(2, '0')}" }.toSet()
      val input =
        WebullPublisher(
          topic = "dorvud.webull.raw.v1",
          producer = rawProducer,
          progress = progress,
          priorityTopic = "dorvud.webull.priority.v1",
          prioritySymbols = symbols22,
          priorityProducer = priorityProducer,
          priorityQueueCapacity = 8,
          retryDelayMs = 50L,
        )
      val publisher = launch { input.publish() }
      try {
        // Fill 1 in-flight + 8 queued pre-overflow ticks, then drop 5 ticks to latch a 22-symbol MQTT barrier.
        val preOverflow = (1..9).map { mqttTickCapture("S01") }
        input.enqueue(preOverflow.first())
        withTimeout(5_000) { while (priorityProducer.history().size < 1) delay(10) }
        preOverflow.drop(1).forEach { input.enqueue(it) }
        repeat(5) { input.enqueue(mqttTickCapture("S02")) }
        withTimeout(5_000) { while (progress.acknowledged.get() < 14L) delay(10) }
        assertEquals(5L, progress.priorityDropped.get())

        // Drain the 9 pre-overflow ticks.
        repeat(9) { idx ->
          withTimeout(5_000) { while (priorityProducer.history().size < idx + 1) delay(10) }
          priorityProducer.completeNext()
        }
        withTimeout(5_000) { while (progress.priorityAcknowledged.get() < 9L) delay(10) }

        // Drain the 22-symbol MQTT gap wave while live RTH ticks arrive mid-wave.
        val liveDuringWave = (1..6).map { idx -> mqttTickCapture("S${idx.toString().padStart(2, '0')}") }
        repeat(22) { gapIdx ->
          val expectedSent = 9 + gapIdx + 1
          withTimeout(5_000) { while (priorityProducer.history().size < expectedSent) delay(10) }
          if (gapIdx < liveDuringWave.size) {
            input.enqueue(liveDuringWave[gapIdx])
          }
          priorityProducer.completeNext()
        }
        withTimeout(5_000) { while (progress.priorityAcknowledged.get() < 31L) delay(10) }

        // Drain all 6 live ticks buffered behind the gap wave.
        repeat(liveDuringWave.size) { idx ->
          val expectedSent = 31 + idx + 1
          withTimeout(5_000) { while (priorityProducer.history().size < expectedSent) delay(10) }
          priorityProducer.completeNext()
        }
        input.close()
        withTimeout(5_000) { publisher.join() }

        val history = priorityProducer.history()
        assertEquals(37, history.size)
        assertEquals(5L, progress.priorityDropped.get(), "live arrivals during gap wave must not trigger secondary drops or livelock")
        assertEquals(22L, progress.priorityOverflowGaps.get())
        assertEquals(symbols22.sorted(), history.subList(9, 31).map { it.key() })
        assertEquals(
          liveDuringWave.map { it.captureId },
          history.subList(31, 37).map { decodeWebullCapture(it.value()).captureId },
        )
      } finally {
        input.close()
        publisher.cancelAndJoin()
        rawProducer.close()
        priorityProducer.close()
      }
    }

  @Test
  fun `priority HTTP bars and single bar overflow gap share the single bars key across 22 priority symbols`() =
    runBlocking {
      val rawProducer = MockProducer<String, String>(true, null, StringSerializer(), StringSerializer())
      val priorityProducer = MockProducer<String, String>(false, null, StringSerializer(), StringSerializer())
      val progress = WebullProgress()
      val symbols22 = (1..22).map { "S${it.toString().padStart(2, '0')}" }.toSet()
      val input =
        WebullPublisher(
          topic = "dorvud.webull.raw.v1",
          producer = rawProducer,
          progress = progress,
          priorityTopic = "dorvud.webull.priority.v1",
          prioritySymbols = symbols22,
          priorityProducer = priorityProducer,
          priorityQueueCapacity = 1,
          retryDelayMs = 50L,
        )
      val publisher = launch { input.publish() }
      try {
        val batch1 = barBatchCapture(listOf("S01", "S02"))
        val batch2 = barBatchCapture(listOf("S21", "S22"))
        val droppedBar = barBatchCapture(listOf("S03", "S04"))
        input.enqueue(batch1)
        withTimeout(5_000) { while (priorityProducer.history().size < 1) delay(10) }
        input.enqueue(batch2)
        input.enqueue(droppedBar)
        withTimeout(5_000) { while (progress.acknowledged.get() < 3L) delay(10) }
        assertEquals(1L, progress.priorityDropped.get())

        // Drain batch1, batch2, and the single "bars" overflow gap (never 22 gaps).
        repeat(3) { idx ->
          withTimeout(5_000) { while (priorityProducer.history().size < idx + 1) delay(10) }
          priorityProducer.completeNext()
        }
        val recoveredBar = barBatchCapture(listOf("S01", "S22"))
        input.enqueue(recoveredBar)
        withTimeout(5_000) { while (priorityProducer.history().size < 4) delay(10) }
        priorityProducer.completeNext()
        input.close()
        withTimeout(5_000) { publisher.join() }

        val history = priorityProducer.history()
        assertEquals(4, history.size)
        assertEquals(listOf("bars", "bars", "bars", "bars"), history.map { it.key() })
        assertEquals(1L, progress.priorityOverflowGaps.get())
        val barGap = parseGapJson(history[2])
        assertEquals("bars", barGap["channel"]?.jsonPrimitive?.content)
        assertEquals("priority_buffer_overflow", barGap["reason"]?.jsonPrimitive?.content)
        assertEquals(1L, barGap["droppedCaptures"]?.jsonPrimitive?.long)
        assertEquals(symbols22.sorted(), barGap["symbols"]?.jsonArray?.map { it.jsonPrimitive.content })
        assertEquals(recoveredBar.captureId, decodeWebullCapture(history[3].value()).captureId)
      } finally {
        input.close()
        publisher.cancelAndJoin()
        rawProducer.close()
        priorityProducer.close()
      }
    }

  @Test
  fun `ordinary collector MQTT gaps route through affected symbol keys and preserve raw archive`() =
    runBlocking {
      val rawProducer = MockProducer<String, String>(true, null, StringSerializer(), StringSerializer())
      val priorityProducer = MockProducer<String, String>(true, null, StringSerializer(), StringSerializer())
      val progress = WebullProgress()
      val input =
        WebullPublisher(
          topic = "dorvud.webull.raw.v1",
          producer = rawProducer,
          progress = progress,
          priorityTopic = "dorvud.webull.priority.v1",
          prioritySymbols = setOf("AAPL", "SPY"),
          priorityProducer = priorityProducer,
          priorityQueueCapacity = 2,
        )
      val publisher = launch { input.publish() }
      try {
        val processStartGap =
          webullCapture(
            WebullSource.Collector("gap"),
            """{"channel":"mqtt","reason":"process_start_unknown_stream_gap","barRecoveryMinutes":5}""".toByteArray(),
          )
        val scopedMqttGap =
          webullCapture(
            WebullSource.Collector("gap"),
            """{"channel":"mqtt","symbols":["SPY","ZZZZ"],"reason":"symbol_reset"}""".toByteArray(),
          )
        input.enqueue(processStartGap)
        input.enqueue(scopedMqttGap)
        input.close()
        withTimeout(5_000) { publisher.join() }

        assertEquals(2, rawProducer.history().size)
        assertEquals(listOf("control", "control"), rawProducer.history().map { it.key() })

        val priorityRecords = priorityProducer.history()
        assertEquals(3, priorityRecords.size)
        assertEquals(listOf("AAPL", "SPY", "SPY"), priorityRecords.map { it.key() })
        val startAapl = parseGapJson(priorityRecords[0])
        val startSpy = parseGapJson(priorityRecords[1])
        val scopedSpy = parseGapJson(priorityRecords[2])
        assertEquals(listOf("AAPL"), startAapl["symbols"]?.jsonArray?.map { it.jsonPrimitive.content })
        assertEquals("process_start_unknown_stream_gap", startAapl["reason"]?.jsonPrimitive?.content)
        assertEquals(listOf("SPY"), startSpy["symbols"]?.jsonArray?.map { it.jsonPrimitive.content })
        assertEquals("process_start_unknown_stream_gap", startSpy["reason"]?.jsonPrimitive?.content)
        assertEquals(listOf("SPY"), scopedSpy["symbols"]?.jsonArray?.map { it.jsonPrimitive.content })
        assertEquals("symbol_reset", scopedSpy["reason"]?.jsonPrimitive?.content)
        assertEquals(0L, progress.priorityDropped.get())
      } finally {
        input.close()
        publisher.cancelAndJoin()
        rawProducer.close()
        priorityProducer.close()
      }
    }

  @Test
  fun `unscopable malformed MQTT capture fans out per-symbol gaps in FIFO order and preserves overflow behavior`() =
    runBlocking {
      val rawProducer = MockProducer<String, String>(true, null, StringSerializer(), StringSerializer())
      val priorityProducer = MockProducer<String, String>(false, null, StringSerializer(), StringSerializer())
      val progress = WebullProgress()
      val input =
        WebullPublisher(
          topic = "dorvud.webull.raw.v1",
          producer = rawProducer,
          progress = progress,
          priorityTopic = "dorvud.webull.priority.v1",
          prioritySymbols = setOf("AAPL", "SPY"),
          priorityProducer = priorityProducer,
          priorityQueueCapacity = 1,
          retryDelayMs = 50L,
        )
      val publisher = launch { input.publish() }
      try {
        // Phase 1: normal FIFO fanout (1 in-flight + 1 Fanout entry fits inside capacity=1 with zero drops).
        val preTick = mqttTickCapture("AAPL")
        val sessionId = UUID.randomUUID().toString()
        val corrupt1 = webullCapture(WebullSource.Mqtt(sessionId, "tick"), byteArrayOf(0x12, 0x05, 0x01))
        input.enqueue(preTick)
        withTimeout(5_000) { while (priorityProducer.history().size < 1) delay(10) }
        input.enqueue(corrupt1)

        // Phase 2: queue is now full (1 Fanout entry occupies the single slot), so a second corrupt MQTT drops into OverflowBarrier.
        val corrupt2 = webullCapture(WebullSource.Mqtt(sessionId, "quote"), byteArrayOf(0x00))
        input.enqueue(corrupt2)
        withTimeout(5_000) { while (progress.acknowledged.get() < 3L) delay(10) }
        assertEquals(1L, progress.priorityDropped.get())

        // Drain preTick (1), corrupt1 per-symbol gaps (2: AAPL, SPY), and OverflowBarrier per-symbol mqtt gaps (2: AAPL, SPY).
        repeat(5) { idx ->
          withTimeout(5_000) { while (priorityProducer.history().size < idx + 1) delay(10) }
          priorityProducer.completeNext()
        }
        val postTick = mqttTickCapture("SPY")
        input.enqueue(postTick)
        withTimeout(5_000) { while (priorityProducer.history().size < 6) delay(10) }
        priorityProducer.completeNext()
        input.close()
        withTimeout(5_000) { publisher.join() }

        // Raw archive receives every original capture verbatim.
        assertEquals(
          listOf(preTick.captureId, corrupt1.captureId, corrupt2.captureId, postTick.captureId),
          rawProducer.history().map { decodeWebullCapture(it.value()).captureId },
        )

        val history = priorityProducer.history()
        assertEquals(6, history.size)
        assertTrue(history.none { it.key() == "control" })
        assertEquals(listOf("AAPL", "AAPL", "SPY", "AAPL", "SPY", "SPY"), history.map { it.key() })
        assertEquals(preTick.captureId, decodeWebullCapture(history[0].value()).captureId)
        for ((idx, sym) in listOf(1 to "AAPL", 2 to "SPY")) {
          val gap = parseGapJson(history[idx])
          assertEquals("mqtt", gap["channel"]?.jsonPrimitive?.content)
          assertEquals("malformed_mqtt_capture", gap["reason"]?.jsonPrimitive?.content)
          assertEquals(sessionId, gap["sessionId"]?.jsonPrimitive?.content)
          assertEquals(listOf(sym), gap["symbols"]?.jsonArray?.map { it.jsonPrimitive.content })
        }
        for ((idx, sym) in listOf(3 to "AAPL", 4 to "SPY")) {
          val gap = parseGapJson(history[idx])
          assertEquals("mqtt", gap["channel"]?.jsonPrimitive?.content)
          assertEquals("priority_buffer_overflow", gap["reason"]?.jsonPrimitive?.content)
          assertEquals(1L, gap["droppedCaptures"]?.jsonPrimitive?.long)
          assertEquals(listOf(sym), gap["symbols"]?.jsonArray?.map { it.jsonPrimitive.content })
        }
        assertEquals(postTick.captureId, decodeWebullCapture(history[5].value()).captureId)
      } finally {
        input.close()
        publisher.cancelAndJoin()
        rawProducer.close()
        priorityProducer.close()
      }
    }
}
