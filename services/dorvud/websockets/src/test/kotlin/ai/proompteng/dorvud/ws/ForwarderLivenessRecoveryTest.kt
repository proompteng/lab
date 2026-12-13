package ai.proompteng.dorvud.ws

import io.ktor.client.HttpClient
import io.ktor.client.plugins.HttpSend
import io.ktor.client.plugins.plugin
import io.ktor.http.encodedPath
import io.ktor.server.application.ApplicationCallPipeline
import io.ktor.server.application.call
import io.ktor.server.application.install
import io.ktor.server.cio.CIO
import io.ktor.server.engine.embeddedServer
import io.ktor.server.request.path
import io.ktor.server.routing.routing
import io.ktor.server.websocket.WebSockets
import io.ktor.server.websocket.webSocket
import io.ktor.websocket.Frame
import io.ktor.websocket.readText
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.apache.kafka.clients.producer.Callback
import org.apache.kafka.clients.producer.KafkaProducer
import org.apache.kafka.clients.producer.ProducerRecord
import org.apache.kafka.clients.producer.RecordMetadata
import java.io.IOException
import java.time.Instant
import java.util.concurrent.CompletableFuture
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import io.ktor.client.engine.cio.CIO as ClientCIO
import io.ktor.client.plugins.websocket.WebSockets as ClientWebSockets

class ForwarderLivenessRecoveryTest {
  @Test
  fun `recovered core equity feed stays alive while non-core crypto feed reconnects after prior proxy error`() =
    runBlocking {
      val clock = AtomicLong(Instant.parse("2026-12-12T21:20:00Z").toEpochMilli())
      val releaseCrypto = CompletableDeferred<Unit>()
      val failFirstEquityHandshake = AtomicBoolean(true)
      val equitySubscribed = CompletableDeferred<Unit>()
      val cryptoSubscribed = CompletableDeferred<Unit>()

      val server =
        embeddedServer(CIO, port = 0) {
          install(WebSockets)
          intercept(ApplicationCallPipeline.Plugins) {
            if (call.request.path() == "/v1beta3/crypto/us" && !releaseCrypto.isCompleted) {
              releaseCrypto.await()
            }
          }
          routing {
            for (path in listOf("/v2/iex", "/v1beta3/crypto/us")) {
              webSocket(path) {
                send(Frame.Text("""[{"T":"success","msg":"connected"}]"""))
                incoming.receive()
                send(Frame.Text("""[{"T":"success","msg":"authenticated"}]"""))
                val subscription = Json.parseToJsonElement((incoming.receive() as Frame.Text).readText()).jsonObject
                val ack = JsonObject(subscription - "action" + ("T" to JsonPrimitive("subscription")))
                send(Frame.Text(JsonArray(listOf(ack)).toString()))
                if (path.endsWith("/iex")) {
                  equitySubscribed.complete(Unit)
                } else {
                  cryptoSubscribed.complete(Unit)
                }
                for (frame in incoming) Unit
              }
            }
          }
        }.start(wait = false)

      val port = server.resolvedConnectors().single().port
      val producer = mockk<KafkaProducer<String, String>>(relaxed = true)
      val metadata = mockk<RecordMetadata>()
      every { producer.send(any<ProducerRecord<String, String>>(), any<Callback>()) } answers {
        secondArg<Callback>().onCompletion(metadata, null)
        CompletableFuture.completedFuture(metadata)
      }

      val config =
        ForwarderConfig.fromEnv(
          mapOf(
            "ALPACA_KEY_ID" to "key",
            "ALPACA_SECRET_KEY" to "secret",
            "ALPACA_STREAM_URL" to "ws://127.0.0.1:$port",
            "SYMBOLS" to "SPY",
            "ALPACA_CRYPTO_SYMBOLS" to "BTC/USD",
            "TOPIC_CRYPTO_EVENTS" to "crypto-events",
            "RECONNECT_BASE_MS" to "20",
            "RECONNECT_MAX_MS" to "40",
            "HEALTH_NOT_READY_KILL_AFTER_MS" to "120000",
          ),
        )

      val client =
        HttpClient(ClientCIO) {
          install(ClientWebSockets)
        }.apply {
          plugin(HttpSend).intercept { request ->
            if (request.url.encodedPath.endsWith("/iex") && failFirstEquityHandshake.compareAndSet(true, false)) {
              throw IOException("Can not establish tunnel connection")
            }
            execute(request)
          }
        }

      val app = ForwarderApp(config, producerFactory = { producer }, nowMs = clock::get, httpClient = client)
      val job = app.start()
      try {
        withTimeout(5_000) { equitySubscribed.await() }
        // Give setWsReady(true) a beat to settle without calling /readyz first (mirrors /healthz probe order).
        delay(100)

        // Advance well past HEALTH_NOT_READY_KILL_AFTER_MS while non-core crypto is still establishing.
        clock.addAndGet(180_000)
        assertTrue(
          app.isAlive(),
          "Healthy authenticated core feed=iex must not fail /healthz liveness because of stale pre-recovery error while crypto reconnects",
        )

        val info = app.readinessInfo()
        assertFalse(info.ready)
        assertTrue(info.gates.alpacaWs)
        assertTrue(info.gates.kafka)
        assertTrue(info.gates.tradeUpdates)
        assertFalse(info.gates.marketDataChannels)
        assertEquals(ReadinessErrorClass.MarketDataChannelStarvation.id, info.errorClass)
        assertTrue(app.isAlive())

        // Once crypto connects, readiness flips ready immediately.
        releaseCrypto.complete(Unit)
        withTimeout(5_000) { cryptoSubscribed.await() }
        withTimeout(5_000) { while (!app.isReady()) delay(10) }
        assertTrue(app.isAlive())
      } finally {
        releaseCrypto.complete(Unit)
        app.stop()
        withTimeout(5_000) { job.join() }
        server.stop(0, 1000)
      }
    }

  @Test
  fun `stalled core equity feed still fails liveness after kill threshold`() =
    runBlocking {
      val clock = AtomicLong(Instant.parse("2026-12-12T21:20:00Z").toEpochMilli())
      val equityStalled = CompletableDeferred<Unit>()
      val server =
        embeddedServer(CIO, port = 0) {
          install(WebSockets)
          intercept(ApplicationCallPipeline.Plugins) {
            if (call.request.path() == "/v2/iex") {
              equityStalled.complete(Unit)
              awaitCancellation()
            }
          }
          routing {
            webSocket("/v2/iex") { for (frame in incoming) Unit }
          }
        }.start(wait = false)

      val port = server.resolvedConnectors().single().port
      val producer = mockk<KafkaProducer<String, String>>(relaxed = true)
      val config =
        ForwarderConfig.fromEnv(
          mapOf(
            "ALPACA_KEY_ID" to "key",
            "ALPACA_SECRET_KEY" to "secret",
            "ALPACA_STREAM_URL" to "ws://127.0.0.1:$port",
            "SYMBOLS" to "SPY",
            "HEALTH_NOT_READY_KILL_AFTER_MS" to "120000",
          ),
        )

      val app = ForwarderApp(config, producerFactory = { producer }, nowMs = clock::get)
      val job = app.start()
      try {
        withTimeout(5_000) { equityStalled.await() }
        delay(50)
        assertFalse(app.isReady())
        assertTrue(app.isAlive())
        clock.addAndGet(120_000)
        assertFalse(app.isAlive(), "Core feed=iex remaining unestablished past threshold must still fail liveness")
      } finally {
        app.stop()
        withTimeout(5_000) { job.join() }
        server.stop(0, 1000)
      }
    }
}
