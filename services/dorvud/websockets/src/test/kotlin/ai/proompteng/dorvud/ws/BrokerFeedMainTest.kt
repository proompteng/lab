package ai.proompteng.dorvud.ws

import io.ktor.client.HttpClient
import io.ktor.client.request.get
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.application.call
import io.ktor.server.application.install
import io.ktor.server.cio.CIO
import io.ktor.server.engine.embeddedServer
import io.ktor.server.request.receiveText
import io.ktor.server.response.header
import io.ktor.server.response.respondText
import io.ktor.server.response.respondTextWriter
import io.ktor.server.routing.Route
import io.ktor.server.routing.get
import io.ktor.server.routing.post
import io.ktor.server.routing.routing
import io.ktor.server.websocket.WebSockets
import io.ktor.server.websocket.webSocket
import io.ktor.websocket.Frame
import io.ktor.websocket.WebSocketSession
import io.ktor.websocket.close
import io.ktor.websocket.readText
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import io.ktor.client.engine.cio.CIO as ClientCIO

class BrokerFeedMainTest {
  private val accountId = "00000000-0000-4000-8000-000000000001"
  private val identity = brokerFeedIdentityHash(accountId)
  private val revision = "b".repeat(40)
  private val cursor = "01KH7JBG000000000000000002"
  private val cursorFields =
    """"cursor":"$cursor","caughtUp":true,"fillFeeComplete":true,"sourceRevision":"$revision","projectionContract":"$BROKER_ACTIVITY_PROJECTION_CONTRACT""""

  private val cursors = AtomicInteger()
  private val rejectedSessions = AtomicInteger()
  private val sessions = AtomicInteger()
  private val socket = AtomicReference<WebSocketSession>()
  private val streams = Channel<Channel<Unit>>(Channel.UNLIMITED)
  private val heartbeats = AtomicInteger()

  private suspend fun ApplicationCall.message(): JsonObject {
    val signed = Json.parseToJsonElement(receiveText()).jsonObject
    return Json.parseToJsonElement(signed.getValue("message").jsonPrimitive.content).jsonObject
  }

  private fun Route.paperProxy() {
    // CIO sends absolute request targets to the configured HTTP proxy.
    get("http://paper.invalid/v2/account") {
      check(call.request.headers["APCA-API-KEY-ID"] == "test-key")
      check(call.request.headers["APCA-API-SECRET-KEY"] == "test-secret")
      call.respondText("""{"id":"$accountId","created_at":"2026-07-22T16:32:23Z"}""")
    }
    webSocket("ws://paper.invalid/stream") {
      val auth = Json.parseToJsonElement((incoming.receive() as Frame.Text).readText()).jsonObject
      check(auth["key"]?.jsonPrimitive?.content == "test-key" && auth["secret"]?.jsonPrimitive?.content == "test-secret")
      send(Frame.Text("""{"stream":"authorization","data":{"status":"authorized"}}"""))
      check((incoming.receive() as Frame.Text).readText().contains("trade_updates"))
      socket.set(this)
      send(Frame.Text("""{"stream":"listening","data":{"streams":["trade_updates"]}}"""))
      for (frame in incoming) error("unexpected frame")
    }
    get("http://paper.invalid/v2beta1/events/activities") {
      check(call.request.queryParameters["since_id"] == cursor)
      check(call.request.queryParameters["until_id"] == null)
      val ticks = Channel<Unit>()
      streams.send(ticks)
      call.response.header("x-request-id", "test-request")
      call.respondTextWriter(ContentType.Text.EventStream) {
        for (tick in ticks) {
          write(": heartbeat\n\n")
          flush()
        }
      }
    }
  }

  private fun Route.restate() {
    post("/BaynBrokerActivities/$identity/cursor") {
      cursors.incrementAndGet()
      call.respondText("{$cursorFields}")
    }
    post("/BaynBrokerObservations/$identity/notify") {
      val message = call.message()
      val session = message.getValue("session").jsonObject
      check(message["_tag"]?.jsonPrimitive?.content == "SessionReady")
      if (session["sourceRevision"]?.jsonPrimitive?.content != revision) {
        rejectedSessions.incrementAndGet()
        call.respondText("broker notification source revision mismatch", status = HttpStatusCode.Conflict)
      } else {
        sessions.incrementAndGet()
        call.respondText(
          """{"accepted":true,"eventId":${message["eventId"]},"sourceRevision":"$revision","projectionContract":"$BROKER_SOURCE_PROJECTION_CONTRACT"}""",
        )
      }
    }
    post("/BaynBrokerActivities/$identity/heartbeat") {
      val message = call.message()
      val session = message.getValue("session").jsonObject
      check(session["sourceRevision"]?.jsonPrimitive?.content == revision)
      check(message.getValue("cursor").jsonPrimitive.content == cursor)
      if (heartbeats.incrementAndGet() == 1) {
        call.respondText("broker activity owner revision is retired", status = HttpStatusCode.Conflict)
      } else {
        call.respondText("""{"accepted":true,"eventId":${message["eventId"]},$cursorFields}""")
      }
    }
  }

  @Test
  fun `only acknowledged streams reset retry and stopped streams cannot become ready`() {
    val state = BrokerStreams()
    val trades = BrokerStream.TRADE_UPDATES
    state.acknowledged(BrokerStream.ACTIVITIES)
    repeat(20) {
      assertEquals(false, state.ready())
      assertEquals((it + 1).coerceAtMost(16), state.disconnected(trades))
      assertFailsWith<IllegalStateException> { state.acknowledged(trades) }
      state.reconnect(trades)
    }
    state.acknowledged(trades)
    assertEquals(true, state.ready())
    assertEquals(1, state.disconnected(trades))
    assertEquals(false, state.ready())
    assertEquals(true, state.ready(BrokerStream.ACTIVITIES))
    state.reconnect(trades)
    state.acknowledged(trades)
    state.stop(trades)
    assertEquals(false, state.ready())
    assertFailsWith<IllegalStateException> { state.acknowledged(trades) }
    assertFailsWith<IllegalStateException> { state.reconnect(trades) }
  }

  @Test
  fun `a stale feed fails closed and its replacement becomes ready through owner handoff and idle reconnects`() =
    runBlocking {
      val server =
        embeddedServer(CIO, host = "127.0.0.1", port = 0) {
          install(WebSockets)
          routing {
            paperProxy()
            restate()
          }
        }.start(wait = false)
      val base = "http://127.0.0.1:${server.resolvedConnectors().single().port}"
      val probe = HttpClient(ClientCIO)

      suspend fun withFeed(
        source: String,
        checkReadiness: suspend (String) -> Unit,
      ) {
        val connection =
          BrokerFeedConnection(
            accountId,
            "test-key",
            "test-secret",
            source,
            accountUrl = "http://paper.invalid/v2/account",
            streamUrl = "ws://paper.invalid/stream",
            activityUrl = "http://paper.invalid/v2beta1/events/activities",
          )
        val port = CompletableDeferred<Int>()
        val job = launch { runVerifiedBrokerFeed(BrokerFeedSettings(connection, base, base), 0, port::complete) }
        try {
          withTimeout(45_000) { checkReadiness("http://127.0.0.1:${port.await()}/readyz") }
        } finally {
          job.cancelAndJoin()
        }
      }

      suspend fun awaitStatus(
        url: String,
        status: HttpStatusCode,
      ) {
        while (probe.get(url).status != status) delay(10)
      }

      suspend fun checkGauges(
        url: String,
        trades: Int,
        activities: Int,
      ) {
        val metrics = probe.get(url.replace("/readyz", "/metrics")).bodyAsText()

        fun gauge(name: String) =
          metrics
            .lineSequence()
            .first { it.startsWith("$name ") }
            .substringAfter(' ')
            .toDouble()
        assertEquals(trades.toDouble(), gauge("dorvud_broker_trade_updates_ready"))
        assertEquals(activities.toDouble(), gauge("dorvud_broker_activities_ready"))
        assertEquals((trades * activities).toDouble(), gauge("dorvud_broker_feed_ready"))
      }

      try {
        withFeed("a".repeat(40)) { url ->
          while (cursors.get() < 2 || rejectedSessions.get() < 2) delay(10)
          assertEquals(HttpStatusCode.ServiceUnavailable, probe.get(url).status)
          checkGauges(url, 0, 0)
          assertEquals(0, sessions.get())
          check(streams.tryReceive().isFailure)
        }
        withFeed(revision) { url ->
          val early = streams.receive()
          early.send(Unit)
          val live = streams.receive()
          early.close()
          while (sessions.get() < 1) delay(10)
          assertEquals(HttpStatusCode.ServiceUnavailable, probe.get(url).status)
          live.send(Unit)
          awaitStatus(url, HttpStatusCode.OK)
          checkGauges(url, 1, 1)

          // No trades for a full 20s WebSocket ping interval, beyond the ordinary 10s HTTP deadline.
          delay(21_000)
          assertEquals(HttpStatusCode.OK, probe.get(url).status)
          live.send(Unit)
          while (heartbeats.get() < 3) delay(10)
          assertEquals(HttpStatusCode.OK, probe.get(url).status)

          socket.get().close()
          awaitStatus(url, HttpStatusCode.ServiceUnavailable)
          checkGauges(url, 0, 1)
          awaitStatus(url, HttpStatusCode.OK)
          assertEquals(2, sessions.get())

          live.close()
          awaitStatus(url, HttpStatusCode.ServiceUnavailable)
          val resumed = streams.receive()
          checkGauges(url, 1, 0)
          resumed.send(Unit)
          awaitStatus(url, HttpStatusCode.OK)
          assertEquals(4, heartbeats.get())
          resumed.close()
        }
      } finally {
        probe.close()
        server.stop(0, 1000)
      }
    }
}
