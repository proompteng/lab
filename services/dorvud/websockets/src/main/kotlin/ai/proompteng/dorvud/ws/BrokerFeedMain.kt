package ai.proompteng.dorvud.ws

import ai.proompteng.dorvud.platform.Metrics
import io.ktor.client.HttpClient
import io.ktor.client.engine.ProxyBuilder
import io.ktor.client.plugins.HttpTimeout
import io.ktor.client.plugins.websocket.WebSockets
import io.ktor.http.HttpStatusCode
import io.ktor.http.Url
import io.ktor.server.application.call
import io.ktor.server.cio.CIO
import io.ktor.server.engine.embeddedServer
import io.ktor.server.response.respondText
import io.ktor.server.routing.get
import io.ktor.server.routing.routing
import io.micrometer.core.instrument.Gauge
import io.micrometer.prometheusmetrics.PrometheusMeterRegistry
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import mu.KotlinLogging
import io.ktor.client.engine.cio.CIO as ClientCIO

private val brokerFeedLogger = KotlinLogging.logger {}

internal enum class BrokerFeedStage {
  ACCOUNT,
  ACTIVITY_STREAM,
  CURSOR,
  NOTIFY,
  INGEST,
  CATCHUP,
  HEARTBEAT,
}

internal enum class BrokerFeedReason {
  HTTP_REJECTED,
  ACCOUNT_MISMATCH,
  IDLE_TIMEOUT,
  STREAM_ENDED,
  INVALID_RECEIPT,
  SOURCE_REVISION_MISMATCH,
  PROJECTION_CONTRACT_MISMATCH,
  EVENT_MISMATCH,
}

internal class BrokerFeedRejection(
  val stage: BrokerFeedStage,
  val reason: BrokerFeedReason,
  val status: Int,
) : IllegalStateException("$stage: $reason ($status)")

// Transport and parser messages can contain credentials or entire response bodies.
internal fun brokerFeedFailureLog(
  stream: String,
  failure: Exception,
): String {
  val context =
    when (failure) {
      is BrokerFeedRejection ->
        "stage=${failure.stage.name.lowercase()} reason=${failure.reason.name.lowercase()} http_status=${failure.status}"
      is BrokerIngressUnavailable -> "stage=${failure.stage.name.lowercase()} reason=unavailable http_status=${failure.status}"
      is BrokerStreamAuthenticationException -> "stage=websocket_auth reason=unauthorized"
      is BrokerStreamEstablishmentTimeoutException -> "stage=websocket_establishment reason=timeout"
      else -> "stage=session"
    }
  return "Verified broker feed session ended stream=$stream failure_class=${failure.javaClass.simpleName} $context"
}

object BrokerFeedMain {
  @JvmStatic
  fun main(args: Array<String>) {
    require(args.isEmpty()) { "broker feed is configured through its environment" }
    val settings = BrokerFeedSettings.fromEnv(System.getenv())
    runBlocking {
      val owner = currentCoroutineContext().job
      val shutdown = Thread { runBlocking { owner.cancelAndJoin() } }
      Runtime.getRuntime().addShutdownHook(shutdown)
      try {
        runVerifiedBrokerFeed(settings)
      } finally {
        runCatching { Runtime.getRuntime().removeShutdownHook(shutdown) }
      }
    }
  }
}

internal suspend fun runVerifiedBrokerFeed(
  settings: BrokerFeedSettings,
  healthPort: Int = 8080,
  onHealthStarted: (Int) -> Unit = {},
) {
  val streams = BrokerStreams()

  fun gauge(
    name: String,
    ready: () -> Boolean,
  ) = Gauge.builder(name) { if (ready()) 1.0 else 0.0 }.register(Metrics.registry)
  val gauges =
    listOf(
      gauge("dorvud_broker_feed_ready", streams::ready),
      gauge("dorvud_broker_trade_updates_ready") { streams.ready(BrokerStream.TRADE_UPDATES) },
      gauge("dorvud_broker_activities_ready") { streams.ready(BrokerStream.ACTIVITIES) },
    )
  val publications = Metrics.registry.counter("dorvud_broker_feed_publications")
  val activityHeartbeats = Metrics.registry.counter("dorvud_broker_activity_heartbeats")
  val failures = Metrics.registry.counter("dorvud_broker_feed_session_failures")
  val brokerClient =
    HttpClient(ClientCIO) {
      engine { proxy = ProxyBuilder.http(Url(settings.proxyUrl)) }
      install(WebSockets) {
        pingInterval = 20_000
        maxFrameSize = ALPACA_TRADE_UPDATE_MAX_FRAME_BYTES
      }
      install(HttpTimeout) {
        connectTimeoutMillis = 10_000
        requestTimeoutMillis = 10_000
      }
    }
  val restateClient =
    HttpClient(ClientCIO) {
      install(HttpTimeout) {
        connectTimeoutMillis = 2_000
        requestTimeoutMillis = 10_000
      }
    }
  val publisher = RestateBrokerPublisher(restateClient, settings.restateIngressUrl, settings.connection.sourceRevision)
  try {
    val health =
      embeddedServer(CIO, port = healthPort) {
        routing {
          get("/healthz") { call.respondText("ok") }
          get("/readyz") {
            val current = streams.ready()
            call.respondText(
              if (current) "ready" else "not_ready",
              status = if (current) HttpStatusCode.OK else HttpStatusCode.ServiceUnavailable,
            )
          }
          get("/metrics") {
            call.respondText((Metrics.registry as? PrometheusMeterRegistry)?.scrape().orEmpty())
          }
        }
      }
    val backoff = ReconnectBackoff(1000, 30_000)
    val tradeFeed =
      VerifiedBrokerFeed(settings.connection, brokerClient, publish = { key, delivery, notification ->
        publisher.publish(key, delivery, notification)
        publications.increment()
      }, onReady = { streams.acknowledged(BrokerStream.TRADE_UPDATES) })
    val activityFeed =
      VerifiedBrokerActivityFeed(
        settings.connection,
        brokerClient,
        cursor = publisher::activityCursor,
        publish = { key, delivery, activity ->
          val receipt = publisher.publishActivity(key, delivery, activity)
          publications.increment()
          receipt
        },
        completeCatchup = { key, delivery, activity ->
          val receipt = publisher.completeActivityCatchup(key, delivery, activity)
          activityHeartbeats.increment()
          receipt
        },
        heartbeat = { key, delivery, activity ->
          val receipt = publisher.publishActivityHeartbeat(key, delivery, activity)
          activityHeartbeats.increment()
          receipt
        },
        onReady = { streams.acknowledged(BrokerStream.ACTIVITIES) },
      )

    suspend fun reconnect(
      stream: BrokerStream,
      collect: suspend () -> Unit,
    ) {
      try {
        while (currentCoroutineContext().isActive) {
          val failure =
            try {
              collect()
              null
            } catch (error: Exception) {
              if (error is CancellationException) throw error
              error
            }
          val attempt = streams.disconnected(stream)
          if (failure != null) {
            failures.increment()
            brokerFeedLogger.warn { brokerFeedFailureLog(stream.name.lowercase(), failure) }
          }
          delay(backoff.nextDelay(attempt))
          streams.reconnect(stream)
        }
      } finally {
        streams.stop(stream)
      }
    }

    try {
      health.start(wait = false)
      onHealthStarted(health.resolvedConnectors().single().port)
      coroutineScope {
        launch { reconnect(BrokerStream.TRADE_UPDATES, tradeFeed::collect) }
        launch { reconnect(BrokerStream.ACTIVITIES, activityFeed::collect) }
      }
    } finally {
      health.stop(0, 1000)
    }
  } finally {
    gauges.forEach { Metrics.registry.remove(it) }
    restateClient.close()
    brokerClient.close()
  }
}
