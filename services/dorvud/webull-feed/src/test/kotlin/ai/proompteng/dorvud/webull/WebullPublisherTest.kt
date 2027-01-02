package ai.proompteng.dorvud.webull

import ai.proompteng.dorvud.platform.WEBULL_BARS_PATH
import ai.proompteng.dorvud.platform.WEBULL_INSTRUMENTS_PATH
import ai.proompteng.dorvud.platform.WebullSource
import ai.proompteng.dorvud.platform.webullCapture
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import org.apache.kafka.clients.producer.Callback
import org.apache.kafka.clients.producer.MockProducer
import org.apache.kafka.clients.producer.ProducerRecord
import org.apache.kafka.clients.producer.RecordMetadata
import org.apache.kafka.common.serialization.StringSerializer
import java.io.ByteArrayOutputStream
import java.time.Instant
import java.util.Collections
import java.util.UUID
import java.util.concurrent.Future
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull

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
        assertEquals(4, priorityRecords.size)
        assertEquals(listOf("AAPL", "SPY", "control", "control"), priorityRecords.map { it.key() })
        // Native payload JSON matches raw archive byte-for-byte.
        assertEquals(rawRecords[0].value(), priorityRecords[0].value())
        assertEquals(rawRecords[2].value(), priorityRecords[1].value())
        assertEquals(rawRecords[6].value(), priorityRecords[2].value())
        assertEquals(rawRecords[7].value(), priorityRecords[3].value())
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
      val input = WebullPublisher(rawTopic, producer, progress, priorityTopic, setOf("AAPL"))
      val publisher = launch { input.publish() }
      try {
        input.enqueue(mqttTickCapture("AAPL"))
        withTimeout(5_000) { while (producer.history().size < 2) delay(10) }
        // Raw topic succeeds, priority topic fails once then succeeds on retry.
        producer.completeNext()
        producer.errorNext(IllegalStateException("priority partition unavailable"))
        withTimeout(7_000) { while (producer.history().size < 3) delay(10) }
        assertEquals(1, producer.history().count { it.topic() == rawTopic })
        assertEquals(2, producer.history().count { it.topic() == priorityTopic })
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
}
