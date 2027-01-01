package ai.proompteng.dorvud.ws

import io.ktor.client.HttpClient
import io.ktor.client.plugins.websocket.webSocketSession
import io.ktor.server.cio.CIO
import io.ktor.server.engine.embeddedServer
import io.ktor.websocket.Frame
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import io.ktor.client.engine.cio.CIO as ClientCIO
import io.ktor.client.plugins.websocket.WebSockets as ClientWebSockets

class IexRelayTest {
  private val channels = listOf("quotes", "trades", "statuses", "lulds", "corrections", "cancelErrors")
  private val roster =
    listOf("SPY", "AAPL", "MSFT", "NVDA", "AMZN", "GOOGL", "META", "AVGO", "AMD", "INTC", "CSCO", "JPM", "BAC", "CVX")
  private val quote =
    """{ "T":"q","S":"SPY","z":"B","bx":"V","ax":"V","bs":12,"as":25""" +
      ""","bp":501.120000,"ap":501.130000,"c":["R"],"t":"2026-01-05T14:30:00.000001234Z" }"""
  private val trade =
    """{"T":"t","S":"NVDA","z":"C","x":"V","i":123456789123456789""" +
      ""","p":143.0000,"s":7,"c":["@"],"t":"2026-01-05T14:30:00.000001235Z"}"""
  private val outside = quote.replace("SPY", "OTHER")
  private val error = """{"T":"error","code":409,"msg":"private"}"""

  private fun ack(
    change: String = "",
    replacement: List<String> = emptyList(),
  ): String {
    val entries =
      channels.joinToString(", ") { channel ->
        val names = if (channel == change) replacement else roster.reversed() + "OTHER"
        """"$channel":${JsonArray(names.map(::JsonPrimitive))}"""
      }
    return """[ { "T":"subscription", "bars":["OTHER"], "dailyBars":[], "updatedBars":[], $entries } ]"""
  }

  private fun IexRelay.accept(input: String) = offer(Frame.Text(input), Json.parseToJsonElement(input))

  private fun IexRelay.ready(): IexRelay.Subscriber {
    accept(ack())
    return assertNotNull(attach(Job()))
  }

  @Test
  fun `requires exact coverage on every channel and rejects control metadata`() {
    val relay = IexRelay()
    assertEquals(roster.toSet(), IexRelay.symbols)
    relay.accept("[$quote]")
    assertNull(relay.attach(Job()))
    for (field in channels) {
      for (list in listOf(emptyList(), listOf("*"), roster.drop(1), roster + "SPY")) {
        relay.accept(ack(field, list))
        assertNull(relay.attach(Job()))
      }
    }
    val invalid =
      listOf(
        ack().replace("quotes", "other"),
        ack("statuses", roster + (1..17).map { "OTHER$it" }),
        ack().replace("\"T\":", "\"msg\":\"private\",\"T\":"),
        ack().replace("\"T\":", "\"T\":\"error\",\"T\":"),
      )
    for (raw in invalid) {
      relay.accept(raw)
      assertNull(relay.attach(Job()))
    }
    relay.accept(ack())
    val active = Job()
    val client = assertNotNull(relay.attach(active))
    assertEquals(ack(), client.ack.decodeToString())
    relay.accept(ack("quotes", roster))
    assertFalse(active.isCancelled)
    assertTrue(client.pending.tryReceive().isFailure)
    relay.accept(ack("statuses", roster.dropLast(1)))
    assertTrue(active.isCancelled)
    assertNull(relay.attach(Job()))
  }

  @Test
  fun `preserves raw numeric tokens and wire order and suppresses empty results`() {
    val relay = IexRelay()
    val client = relay.ready()
    val time = "2026-01-05T14:30:00.000001236Z"
    val status = """{"T":"s","S":"AAPL","t":"$time","z":"C","sc":"H","sm":"halt } { \"here\"","rc":"T12","rm":"é"}"""
    val bands = """{"T":"l","S":"NVDA","t":"$time","z":"C","i":"B","u":110.1,"d":90.0}"""
    val correction =
      """{"T":"c","S":"JPM","t":"$time","z":"A","x":"V","oi":1,"ci":2""" +
        ""","op":100.010,"cp":100.02,"os":1,"cs":2,"oc":[" "],"cc":[" "]}"""
    val cancel = """{"T":"x","S":"BAC","t":"$time","z":"A","x":"V","i":123,"p":5.00,"s":2,"a":"C","c":["@"]}"""
    val bar = """{"T":"b","S":"SPY","t":"$time","c":1.00}"""
    relay.accept("[$outside,$bar]")
    assertTrue(client.pending.tryReceive().isFailure)
    val first = "[ $trade, $outside,$quote, $bar, $trade, $status ]"
    relay.offer(Frame.Binary(true, first.encodeToByteArray()), Json.parseToJsonElement(first))
    relay.accept("[ $bands , $correction, $cancel ]")
    assertEquals(
      "[$trade,$quote,$trade,$status]",
      client.pending
        .tryReceive()
        .getOrThrow()
        .decodeToString(),
    )
    assertEquals(
      "[$bands,$correction,$cancel]",
      client.pending
        .tryReceive()
        .getOrThrow()
        .decodeToString(),
    )
    assertTrue(client.pending.tryReceive().isFailure)
    relay.disconnected()
  }

  @Test
  fun `no partial delivery survives a mixed or invalid frame or lost upstream`() {
    val relay = IexRelay()
    val invalid =
      listOf(
        "[$quote,$error]",
        "[$error,$trade]",
        "[$quote,{}]",
        "[$quote,1]",
        "[]",
        "[$error]",
        "[$quote,${ack().drop(1)}",
        """[$quote,{"T":"success","msg":"private"}]""",
        """[{"T":"q","S":"SPY","key":"private"}]""",
        """[{"T":"q","S":"SPY","c":[{"secret":"private"}]}]""",
        """[{"T":"error","T":"q","S":"SPY"}]""",
      )
    for (raw in invalid) {
      val client = relay.ready()
      relay.accept("[$trade]")
      relay.accept(raw)
      assertTrue(client.pending.tryReceive().isClosed)
      assertNull(relay.attach(Job()))
    }
    val client = relay.ready()
    relay.offer(Frame.Text("[$quote"), Json.parseToJsonElement("[$quote]"))
    assertTrue(client.pending.tryReceive().isClosed)
    assertNull(relay.attach(Job()))
    val mismatched = relay.ready()
    relay.offer(Frame.Text("[$error]"), Json.parseToJsonElement("[$quote]"))
    assertTrue(mismatched.pending.tryReceive().isClosed)
    val next = relay.ready()
    relay.disconnected()
    assertTrue(next.pending.tryReceive().isClosed)
    assertNull(relay.attach(Job()))
  }

  @Test
  fun `only an explicit supplemental 405 exposes the exact primary subset`() {
    val relay = IexRelay()
    val bars = "AAPL AMD AMZN AVGO COHR CRDO GOOGL INTC IWM LITE META MRVL MSFT MU NFLX NVDA QQQ SMH SNDK SPY TSLA WDC".split(" ")
    val initial =
      """[{"T":"subscription","trades":["NVDA"],"quotes":["AAPL","AMZN","GOOGL","META","MSFT","NVDA","QQQ"],""" +
        """"bars":${JsonArray(bars.map(::JsonPrimitive))},"corrections":["NVDA"],"cancelErrors":["NVDA"],"statuses":[],"lulds":[]}]"""
    val declined = """[{"T":"error","code":405,"msg":"private"}]"""

    fun refuse(raw: String = declined) = relay.offer(Frame.Text(raw), Json.parseToJsonElement(raw), pending = true)

    relay.accept(initial)
    assertNull(relay.attach(Job()))
    relay.accept(declined)
    assertNull(relay.attach(Job()))
    for (wrong in listOf(initial.replace("NVDA", "JPM"), initial.replace("IWM", "MS"), initial.replace("QQQ", "BAC"))) {
      relay.accept(wrong)
      refuse()
      assertNull(relay.attach(Job()))
    }
    for (wrong in listOf(declined.replace("405", "410"), declined.replace("}]", "},$trade]"))) {
      relay.accept(initial)
      refuse(wrong)
      assertNull(relay.attach(Job()))
    }
    relay.accept(initial)
    relay.disconnected()
    refuse()
    assertNull(relay.attach(Job()))
    relay.accept(initial)
    refuse()
    val sub = assertNotNull(relay.attach(Job()))
    assertTrue(sub.diagnostic)
    assertEquals(initial, sub.ack.decodeToString())
    val aapl = quote.replace("SPY", "AAPL")
    val other = quote.replace("SPY", "QQQ")
    val outsideTrade = trade.replace("NVDA", "AAPL")
    val band = """{"T":"l","S":"NVDA"}"""
    val cancel = """{"T":"x","S":"NVDA"}"""
    val correction = """{"T":"c","S":"NVDA"}"""
    relay.accept("[$quote,$trade,$band,$aapl,$outsideTrade,$other,$cancel,$correction]")
    assertEquals(
      "[$trade,$aapl,$cancel,$correction]",
      sub.pending
        .tryReceive()
        .getOrThrow()
        .decodeToString(),
    )
    relay.accept(ack())
    assertTrue(sub.pending.tryReceive().isClosed)
    assertFalse(assertNotNull(relay.attach(Job())).diagnostic)
    relay.disconnected()
  }

  @Test
  fun `expanded unique-bounded ack and post-relay supplemental 405 preserve the active observer`() {
    val relay = IexRelay()
    val bars = "AAPL AMD AMZN AVGO COHR CRDO GOOGL INTC IWM LITE META MRVL MSFT MU NFLX NVDA QQQ SMH SNDK SPY TSLA WDC".split(" ")
    val extraTrades = (bars + roster).distinct()
    val extraQuotes = (bars + roster).distinct()
    val entries =
      channels.joinToString(", ") { channel ->
        val names =
          when (channel) {
            "trades" -> extraTrades
            "quotes" -> extraQuotes
            else -> roster
          }
        """"$channel":${JsonArray(names.map(::JsonPrimitive))}"""
      }
    val expandedAck = """[{"T":"subscription","bars":${JsonArray(bars.map(::JsonPrimitive))},"dailyBars":[],"updatedBars":[],$entries}]"""
    relay.accept(expandedAck)
    val job = Job()
    val sub = assertNotNull(relay.attach(job))
    assertFalse(sub.diagnostic)
    val declined = """[{"T":"error","code":405,"msg":"private"}]"""
    relay.offer(Frame.Text(declined), Json.parseToJsonElement(declined), pending = true)
    assertTrue(job.isActive)
    val qqqTrade = trade.replace("NVDA", "QQQ")
    val iwmTrade = trade.replace("NVDA", "IWM")
    val tslaQuote = quote.replace("SPY", "TSLA")
    relay.accept("[$qqqTrade,$iwmTrade,$tslaQuote,$trade,$quote]")
    assertEquals(
      "[$trade,$quote]",
      sub.pending
        .tryReceive()
        .getOrThrow()
        .decodeToString(),
    )
    relay.disconnected()
  }

  @Test
  fun `overflow aborts a stalled consumer without draining a stale prefix`() {
    val relay = IexRelay()
    val job = Job()
    relay.accept(ack())
    val client = assertNotNull(relay.attach(job))
    repeat(256) { relay.accept("[$quote]") }
    assertTrue(job.isActive)
    relay.accept("[$trade]")
    assertTrue(job.isCancelled)
    assertTrue(client.pending.tryReceive().isClosed)
    val next = assertNotNull(relay.attach(Job()))
    relay.accept("[$trade]")
    assertEquals(
      "[$trade]",
      next.pending
        .tryReceive()
        .getOrThrow()
        .decodeToString(),
    )
    val huge = "[${quote.dropLast(1)}${" ".repeat(1500000)}}]"
    repeat(3) { relay.accept(huge) }
    assertTrue(next.pending.tryReceive().isClosed)
    val oversized = relay.ready()
    relay.offer(Frame.Text(" ".repeat(2097153)), Json.parseToJsonElement("[$quote]"))
    assertTrue(oversized.pending.tryReceive().isClosed)
    assertNull(relay.attach(Job()))
  }

  @Test
  fun `exactly one concurrent admission can own the channel`() =
    runBlocking {
      val relay = IexRelay()
      relay.accept(ack())
      val winners = List(24) { async(Dispatchers.Default) { relay.attach(Job()) } }.awaitAll().filterNotNull()
      assertEquals(1, winners.size)
      relay.disconnected()
      assertTrue(
        winners
          .single()
          .pending
          .tryReceive()
          .isClosed,
      )
    }

  @Test
  fun `loopback waits for no client commands and closes on upstream failure`() =
    runBlocking {
      val relay = IexRelay()
      val server = embeddedServer(CIO, host = "127.0.0.1", port = 0) { relay.routes(this) }.start(false)
      val client = HttpClient(ClientCIO) { install(ClientWebSockets) }
      try {
        withTimeout(8000) {
          val url = "ws://127.0.0.1:${server.resolvedConnectors().single().port}/iex"
          val early = client.webSocketSession(url)
          assertNull(early.incoming.receiveCatching().getOrNull())
          relay.accept(ack())
          val one = client.webSocketSession(url)
          assertEquals(ack(), assertIs<Frame.Text>(one.incoming.receive()).data.decodeToString())
          val two = client.webSocketSession(url)
          assertNull(two.incoming.receiveCatching().getOrNull())
          relay.accept("[$quote,$outside,$trade]")
          assertEquals("[$quote,$trade]", assertIs<Frame.Text>(one.incoming.receive()).data.decodeToString())
          relay.accept("[$quote,$error]")
          assertNull(one.incoming.receiveCatching().getOrNull())
          val refused = client.webSocketSession(url)
          assertNull(refused.incoming.receiveCatching().getOrNull())
          relay.accept(ack())
          val fresh = client.webSocketSession(url)
          assertEquals(ack(), assertIs<Frame.Text>(fresh.incoming.receive()).data.decodeToString())
          fresh.send(Frame.Text("unexpected"))
          assertNull(fresh.incoming.receiveCatching().getOrNull())
        }
      } finally {
        relay.disconnected()
        client.close()
        server.stop(100, 500)
      }
    }
}
