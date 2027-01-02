package ai.proompteng.dorvud.webull

import ai.proompteng.dorvud.platform.KafkaAuth
import ai.proompteng.dorvud.platform.KafkaProducerSettings
import ai.proompteng.dorvud.platform.Metrics
import ai.proompteng.dorvud.platform.WEBULL_QUOTES_PATH
import ai.proompteng.dorvud.platform.WebullSource
import ai.proompteng.dorvud.platform.buildProducer
import ai.proompteng.dorvud.platform.inspectWebullCapture
import ai.proompteng.dorvud.platform.webullCapture
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.call
import io.ktor.server.cio.CIO
import io.ktor.server.engine.embeddedServer
import io.ktor.server.response.respondText
import io.ktor.server.routing.get
import io.ktor.server.routing.routing
import io.micrometer.prometheusmetrics.PrometheusMeterRegistry
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.time.DayOfWeek
import java.time.Duration
import java.time.Instant
import java.time.LocalTime
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.temporal.ChronoUnit
import java.util.concurrent.ThreadLocalRandom

internal val WEBULL_MQTT_RECONNECT_BACKOFF_MS = longArrayOf(1_000L, 2_000L, 5_000L, 10_000L)
internal const val WEBULL_MQTT_HEALTHY_SESSION_MS = 30_000L
internal val WEBULL_MARKET_ZONE: ZoneId = ZoneId.of("America/New_York")
private val WEBULL_CATALOG_RELOAD_TIME: LocalTime = LocalTime.of(4, 30)
private val WEBULL_RTH_OPEN: LocalTime = LocalTime.of(9, 30)
private val WEBULL_RTH_CLOSE: LocalTime = LocalTime.of(16, 0)

internal fun webullMqttReconnectDelayMs(
  consecutiveFailures: Int,
  jitterFraction: Double = ThreadLocalRandom.current().nextDouble(),
): Long {
  val index = consecutiveFailures.coerceIn(0, WEBULL_MQTT_RECONNECT_BACKOFF_MS.lastIndex)
  val baseMs = WEBULL_MQTT_RECONNECT_BACKOFF_MS[index]
  val jitter = (baseMs * 0.25 * jitterFraction.coerceIn(0.0, 1.0)).toLong()
  return baseMs + jitter
}

internal fun isWebullRegularTradingHours(
  now: Instant,
  zone: ZoneId = WEBULL_MARKET_ZONE,
): Boolean {
  val zoned = now.atZone(zone)
  val day = zoned.dayOfWeek
  if (day == DayOfWeek.SATURDAY || day == DayOfWeek.SUNDAY) return false
  val localTime = zoned.toLocalTime()
  return !localTime.isBefore(WEBULL_RTH_OPEN) && localTime.isBefore(WEBULL_RTH_CLOSE)
}

internal fun nextWebullCatalogReloadAt(
  now: Instant,
  zone: ZoneId = WEBULL_MARKET_ZONE,
): Instant {
  val zoned = now.atZone(zone)
  val todayTarget = ZonedDateTime.of(zoned.toLocalDate(), WEBULL_CATALOG_RELOAD_TIME, zone)
  val nextTarget =
    if (zoned.isBefore(todayTarget)) {
      todayTarget
    } else {
      ZonedDateTime.of(zoned.toLocalDate().plusDays(1), WEBULL_CATALOG_RELOAD_TIME, zone)
    }
  return nextTarget.toInstant()
}

internal fun nextWebullCatalogReloadDelayMillis(
  now: Instant,
  zone: ZoneId = WEBULL_MARKET_ZONE,
): Long = Duration.between(now, nextWebullCatalogReloadAt(now, zone)).toMillis().coerceAtLeast(1L)

private fun required(
  env: Map<String, String>,
  key: String,
): String = env[key]?.takeIf { it.isNotBlank() } ?: error("$key is required")

internal fun logEvent(
  event: String,
  fields: Map<String, String> = emptyMap(),
) {
  println(
    buildJsonObject {
      put("event", event)
      fields.forEach { (key, value) -> put(key, value) }
    },
  )
}

fun main(args: Array<String>): Unit =
  runBlocking(Dispatchers.IO) {
    val env = System.getenv()
    val credentials =
      WebullCredentials(
        required(env, "WEBULL_APP_KEY"),
        required(env, "WEBULL_APP_SECRET"),
      )
    if (args.contentEquals(arrayOf("probe"))) {
      var validatedResponses = 0
      val api =
        WebullApi(credentials, capture = { source, bytes, receivedAt ->
          inspectWebullCapture(webullCapture(source, bytes, receivedAt))
          validatedResponses++
        })
      val catalog = api.discoverCatalog()
      api.request(WEBULL_QUOTES_PATH, mapOf("symbol" to "AAPL", "category" to "US_STOCK", "depth" to "1"), symbols = listOf("AAPL"))
      val bars = api.completedBars(listOf("AAPL", "SPY"), Instant.now().truncatedTo(ChronoUnit.MINUTES))
      val mqtt = WebullMqtt(credentials, receive = {})
      try {
        mqtt.connect()
        val result = api.subscribeMaximum(mqtt.sessionId, listOf("AAPL", "NVDA", "SPY"))
        logEvent(
          "webull.probe.passed",
          mapOf(
            "acceptedSymbols" to result.accepted.size.toString(),
            "candidateSymbols" to catalog.symbols.size.toString(),
            "validatedResponses" to validatedResponses.toString(),
            "barResponseKeys" to bars.keys.sorted().joinToString(","),
          ),
        )
      } finally {
        mqtt.close {}
      }
      return@runBlocking
    }
    require(args.isEmpty() || args.contentEquals(arrayOf("verify"))) { "use no arguments, 'probe', or 'verify'" }
    val kafka =
      KafkaProducerSettings(
        bootstrapServers = required(env, "KAFKA_BOOTSTRAP_SERVERS"),
        clientId = "dorvud-webull-feed",
        maxRequestSizeBytes = 8 * 1024 * 1024,
        securityProtocol = env["KAFKA_SECURITY_PROTOCOL"] ?: "SASL_PLAINTEXT",
        auth = KafkaAuth(required(env, "KAFKA_SASL_USER"), required(env, "KAFKA_SASL_PASSWORD")),
      )
    if (args.contentEquals(arrayOf("verify"))) {
      verifyWebullArchive(kafka, env["WEBULL_TOPIC"] ?: "dorvud.webull.raw.v1")
      return@runBlocking
    }
    val owner = coroutineContext.job
    val shutdown =
      Thread {
        runBlocking {
          owner.cancel()
          withTimeout(28_000) { owner.join() }
        }
      }
    Runtime.getRuntime().addShutdownHook(shutdown)
    try {
      runWebullFeed(
        credentials,
        kafka,
        env["WEBULL_TOPIC"] ?: "dorvud.webull.raw.v1",
        env["WEBULL_PRIORITY_SYMBOLS"].orEmpty().split(',').filter { it.isNotBlank() },
        env["WEBULL_PRIORITY_TOPIC"]?.takeIf { it.isNotBlank() },
      )
    } finally {
      runCatching { Runtime.getRuntime().removeShutdownHook(shutdown) }
    }
  }

private suspend fun runWebullFeed(
  credentials: WebullCredentials,
  kafka: KafkaProducerSettings,
  topic: String,
  prioritySymbols: List<String>,
  priorityTopic: String? = null,
): Unit =
  coroutineScope {
    val progress = WebullProgress()
    val ingress = coroutineContext.job
    // Input cancellation must not cancel Kafka delivery of captures already accepted into the queue.
    val publisherOwner = Job()
    val producer = buildProducer(kafka)
    val resolvedPriorityTopic = priorityTopic?.takeIf { it.isNotBlank() && it != topic }
    val priorityProducer =
      try {
        resolvedPriorityTopic?.let {
          buildProducer(kafka.copy(clientId = "${kafka.clientId}-priority", lingerMs = 0))
        }
      } catch (failure: Throwable) {
        runCatching { producer.close(java.time.Duration.ofSeconds(2)) }
        throw failure
      }
    val capturePublisher =
      WebullPublisher(
        topic = topic,
        producer = producer,
        progress = progress,
        priorityTopic = resolvedPriorityTopic,
        prioritySymbols = prioritySymbols.toSet(),
        priorityProducer = priorityProducer ?: producer,
      )

    suspend fun control(
      operation: String,
      body: JsonObject,
    ) {
      if (operation == "gap") progress.gaps.incrementAndGet()
      capturePublisher.enqueue(webullCapture(WebullSource.Collector(operation), body.toString().toByteArray()))
    }
    val api =
      WebullApi(credentials, capture = {
        source,
        bytes,
        receivedAt,
        ->
        capturePublisher.enqueue(webullCapture(source, bytes, receivedAt))
      })

    suspend fun loadCatalog(): WebullCatalog {
      while (true) {
        try {
          return api.discoverCatalog()
        } catch (cancelled: CancellationException) {
          throw cancelled
        } catch (failure: Exception) {
          if (failure is WebullApiFailure && failure.status in setOf(401, 403)) throw failure
          logEvent("webull.catalog.retry", mapOf("errorClass" to failure.javaClass.simpleName))
          control(
            "gap",
            buildJsonObject {
              put("channel", "instruments")
              put("errorClass", failure.javaClass.simpleName)
            },
          )
          delay(60_000)
        }
      }
    }
    val server =
      embeddedServer(CIO, port = 8080) {
        routing {
          get("/healthz") { call.respondText("ok") }
          get("/readyz") {
            val hasSubscriptions = progress.accepted.any { (slot, symbols) -> slot in progress.connected && symbols.isNotEmpty() }
            val ready =
              progress.catalog != null && hasSubscriptions &&
                System.currentTimeMillis() - progress.lastAcknowledgedAt.get() < 120_000
            call.respondText(
              if (ready) "ready" else "pending",
              status = if (ready) HttpStatusCode.OK else HttpStatusCode.ServiceUnavailable,
            )
          }
          get("/coverage") { call.respondText(progress.report().toString(), ContentType.Application.Json) }
          get("/metrics") { call.respondText((Metrics.registry as PrometheusMeterRegistry).scrape()) }
        }
      }.start(wait = false)
    val publisher = launch(publisherOwner) { capturePublisher.publish() }
    publisher.invokeOnCompletion { failure ->
      if (failure != null && ingress.isActive) ingress.cancel("Webull publisher failed", failure)
    }
    try {
      control(
        "gap",
        buildJsonObject {
          put("channel", "mqtt")
          put("reason", "process_start_unknown_stream_gap")
          put("barRecoveryMinutes", 5)
        },
      )
      var catalog = loadCatalog()
      while (isActive) {
        val activeCatalog = catalog
        progress.catalog = catalog
        control(
          "catalog",
          buildJsonObject {
            put("catalogId", catalog.identity)
            put("discoveredRows", catalog.discovered)
            put("candidateSymbols", buildJsonArray { catalog.symbols.forEach { add(JsonPrimitive(it)) } })
            put("exclusions", buildJsonObject { catalog.exclusions.forEach { (reason, count) -> put(reason, count) } })
          },
        )
        logEvent("webull.catalog.loaded", mapOf("candidateSymbols" to catalog.symbols.size.toString(), "catalogId" to catalog.identity))
        val bars =
          launch {
            var previousSweep: Instant? = null
            pollWebullBars(
              activeCatalog.symbols,
              prioritySymbols,
              collect = { candidates, cutoff ->
                val batch = candidates.filter { it !in progress.invalidBarSymbols }
                val resolved = candidates.filter { it in progress.invalidBarSymbols }.toMutableSet()
                if (batch.isNotEmpty()) {
                  try {
                    collectWebullBarBatch(
                      batch,
                      fetch = {
                        progress.requestedBars += it
                        val response = api.completedBars(it, cutoff)
                        resolved += observedClosedBarSymbols(it, response, cutoff)
                      },
                      invalid = { symbol ->
                        progress.invalidBarSymbols.add(symbol)
                        resolved += symbol
                      },
                    )
                  } catch (cancelled: CancellationException) {
                    throw cancelled
                  } catch (failure: Exception) {
                    control(
                      "gap",
                      buildJsonObject {
                        put("channel", "bars")
                        put("cutoff", cutoff.toString())
                        put("symbols", buildJsonArray { batch.forEach { add(JsonPrimitive(it)) } })
                        put("errorClass", failure.javaClass.simpleName)
                        if (failure is WebullApiFailure) put("providerCode", failure.code)
                      },
                    )
                  }
                }
                resolved
              },
              sweepStarted = { sweepStartedAt, backgroundSymbols ->
                webullCatalogSweepGap(
                  previousSweep,
                  sweepStartedAt,
                  activeCatalog.identity,
                  backgroundSymbols.filter { it !in progress.invalidBarSymbols },
                )?.let { control("gap", it) }
                previousSweep = sweepStartedAt
              },
              sweepCompleted = { control("coverage", progress.report()) },
            )
          }
        val stream =
          launch {
            val slot = 0
            var candidates = (prioritySymbols.filter { it in activeCatalog.symbols } + activeCatalog.symbols).distinct()
            var consecutiveFailures = 0
            while (isActive) {
              var connectedAtMs: Long? = null
              val mqtt =
                WebullMqtt(credentials, receive = { capture ->
                  runBlocking { withTimeout(5_000) { capturePublisher.enqueue(capture) } }
                }, heartbeat = { progress.lastHeartbeatAt.set(System.currentTimeMillis()) })
              try {
                mqtt.connect()
                val admission = api.subscribeMaximum(mqtt.sessionId, candidates)
                candidates = admission.accepted.toList()
                progress.accepted[slot] = admission.accepted
                progress.connected.add(slot)
                progress.requestedStreaming += admission.requested
                progress.invalidSymbols += admission.invalid
                admission.quotaWitness?.let { progress.quotaWitnesses[slot] = it }
                if (admission.accepted.isEmpty()) return@launch
                connectedAtMs = System.currentTimeMillis()
                control(
                  "subscriptions",
                  buildJsonObject {
                    put("sessionId", mqtt.sessionId)
                    put("slot", slot)
                    put("requested", buildJsonArray { admission.requested.forEach { add(JsonPrimitive(it)) } })
                    put("accepted", buildJsonArray { admission.accepted.forEach { add(JsonPrimitive(it)) } })
                    put("invalid", buildJsonArray { admission.invalid.forEach { add(JsonPrimitive(it)) } })
                    admission.quotaWitness?.let { put("quotaWitness", it) }
                  },
                )
                val failure = mqtt.disconnected.await()
                control(
                  "gap",
                  buildJsonObject {
                    put("channel", "mqtt")
                    put("sessionId", mqtt.sessionId)
                    put("errorClass", failure?.javaClass?.simpleName ?: "connection_closed")
                  },
                )
              } catch (cancelled: CancellationException) {
                throw cancelled
              } catch (failure: Exception) {
                if (failure is WebullApiFailure && failure.status in setOf(401, 403)) {
                  throw failure
                }
                logEvent("webull.mqtt.retry", mapOf("slot" to slot.toString(), "errorClass" to failure.javaClass.simpleName))
                control(
                  "gap",
                  buildJsonObject {
                    put("channel", "mqtt")
                    put("slot", slot)
                    put("errorClass", failure.javaClass.simpleName)
                  },
                )
              } finally {
                progress.connected.remove(slot)
                withContext(NonCancellable) {
                  runCatching { mqtt.close(capturePublisher::enqueue) }.onFailure { failure ->
                    logEvent(
                      "webull.mqtt.close.failure",
                      mapOf(
                        "sessionId" to mqtt.sessionId,
                        "errorClass" to failure.javaClass.simpleName,
                      ),
                    )
                  }
                }
              }
              val sessionDurationMs = connectedAtMs?.let { System.currentTimeMillis() - it } ?: 0L
              if (sessionDurationMs >= WEBULL_MQTT_HEALTHY_SESSION_MS) {
                consecutiveFailures = 0
              }
              val backoffMs = webullMqttReconnectDelayMs(consecutiveFailures)
              consecutiveFailures = (consecutiveFailures + 1).coerceAtMost(WEBULL_MQTT_RECONNECT_BACKOFF_MS.lastIndex)
              logEvent(
                "webull.mqtt.reconnect.wait",
                mapOf(
                  "slot" to slot.toString(),
                  "delayMs" to backoffMs.toString(),
                  "attempt" to consecutiveFailures.toString(),
                ),
              )
              delay(backoffMs)
            }
          }
        var refreshed: WebullCatalog
        while (true) {
          val waitMs = nextWebullCatalogReloadDelayMillis(Instant.now())
          delay(waitMs)
          if (isWebullRegularTradingHours(Instant.now())) continue
          val candidate = loadCatalog()
          if (!isWebullRegularTradingHours(Instant.now())) {
            refreshed = candidate
            break
          }
          logEvent("webull.catalog.reload.deferred", mapOf("reason" to "regular_trading_hours"))
        }
        stream.cancelAndJoin()
        bars.cancelAndJoin()
        progress.accepted.clear()
        progress.invalidSymbols.clear()
        progress.invalidBarSymbols.clear()
        progress.quotaWitnesses.clear()
        progress.requestedStreaming.clear()
        progress.requestedBars.clear()
        catalog = refreshed
      }
      awaitCancellation()
    } finally {
      withContext(NonCancellable) {
        withTimeoutOrNull(20_000) { drainWebullPublisher(ingress, capturePublisher, publisher) }
          ?: logEvent(
            "webull.shutdown.gap",
            mapOf("unacknowledgedCaptures" to (progress.received.get() - progress.acknowledged.get()).toString()),
          )
        capturePublisher.close()
        publisherOwner.cancel()
        publisher.cancelAndJoin()
        server.stop(500, 2_000)
        runCatching { producer.close(java.time.Duration.ofSeconds(4)) }
        priorityProducer?.let { runCatching { it.close(java.time.Duration.ofSeconds(2)) } }
      }
    }
  }
