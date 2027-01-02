package ai.proompteng.dorvud.ta.flink

import org.apache.flink.streaming.api.operators.StreamFlatMap
import org.apache.flink.streaming.runtime.streamrecord.StreamRecord
import org.apache.flink.streaming.util.OneInputStreamOperatorTestHarness
import kotlin.test.Test
import kotlin.test.assertEquals

class LatestTradeExclusionTest {
  @Test
  fun `verified latest REST failover trades enter microbar ingestion while unverified or non-final records are rejected`() {
    OneInputStreamOperatorTestHarness(StreamFlatMap(ParseRecordedTrade())).use { h ->
      h.open()
      val inputs =
        listOf(
          """{"ingestTs":"2026-09-11T14:00:01Z","eventTs":"2026-09-11T14:00:00Z","feed":"iex","channel":"trades","symbol":"AMD","seq":1,"payload":{"p":100,"s":10,"t":"2026-09-11T14:00:00Z"},"source":"rest_latest"}""",
          """{"ingestTs":"2026-09-11T14:00:01Z","eventTs":"2026-09-11T14:00:00Z","feed":"iex","channel":"trades","symbol":"AMD","seq":2,"payload":{"p":100,"s":10,"t":"2026-09-11T14:00:00Z"},"source":"latest_rest"}""",
          """{"ingestTs":"2026-09-11T14:00:01Z","eventTs":"2026-09-11T14:00:00Z","feed":"iex","channel":"trades","symbol":"AMD","seq":3,"payload":{"p":100,"s":10,"t":"2026-09-11T14:00:00Z"},"source":"ws"}""",
          """{"ingestTs":"2026-09-11T14:00:01Z","eventTs":"2026-09-11T14:00:00Z","feed":"iex","channel":"trades","symbol":"AMD","seq":4,"payload":{"p":100,"s":10,"t":"2026-09-11T14:00:00Z"},"source":"rest"}""",
          """{"ingestTs":"2026-09-11T14:00:01Z","eventTs":"2026-09-11T14:00:00Z","feed":"iex","channel":"trades","symbol":"AMD","seq":5,"isFinal":false,"payload":{"p":100,"s":10,"t":"2026-09-11T14:00:00Z"},"source":"rest_latest"}""",
          """{"ingestTs":"2026-09-11T14:00:01Z","eventTs":"2026-09-11T14:00:00Z","feed":"iex","channel":"trades","symbol":"AMD","seq":6,"payload":{"p":100,"s":10,"t":"2026-09-11T14:00:00Z"},"source":"synthetic"}""",
          """{"ingestTs":"2026-09-11T14:00:01Z","eventTs":"2026-09-11T14:00:00Z","feed":"iex","channel":"trades","symbol":"AMD","seq":7,"payload":{"p":0,"s":10,"t":"2026-09-11T14:00:00Z"},"source":"rest_latest"}""",
        )
      inputs.forEachIndexed { offset, body ->
        h.processElement(StreamRecord(ArchiveKafkaRecord("trades", 0, offset.toLong(), body)))
      }
      assertEquals(listOf("rest_latest", "latest_rest", "ws", "rest"), h.extractOutputValues().map { it.envelope.source })
    }
  }
}
