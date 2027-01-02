package ai.proompteng.dorvud.webull

import ai.proompteng.dorvud.platform.Metrics
import ai.proompteng.dorvud.platform.WEBULL_BARS_PATH
import ai.proompteng.dorvud.platform.WebullCapture
import ai.proompteng.dorvud.platform.WebullPayload
import ai.proompteng.dorvud.platform.WebullSource
import ai.proompteng.dorvud.platform.encodeWebullCapture
import ai.proompteng.dorvud.platform.inspectWebullCapture
import ai.proompteng.dorvud.platform.isValidWebullSymbol
import ai.proompteng.dorvud.platform.peekWebullMqttSymbol
import ai.proompteng.dorvud.platform.webullCapture
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.apache.kafka.clients.producer.Producer
import org.apache.kafka.clients.producer.ProducerRecord
import java.time.Duration
import java.util.concurrent.TimeoutException

internal const val DEFAULT_PRIORITY_QUEUE_CAPACITY = 64
internal const val DEFAULT_ACK_TIMEOUT_MS = 70_000L
internal const val DEFAULT_RETRY_DELAY_MS = 5_000L
internal const val DEFAULT_PRIORITY_SHUTDOWN_DRAIN_TIMEOUT_MS = 5_000L

internal enum class PriorityLossScope { BARS, MQTT, BOTH }

private fun parseGapBody(capture: WebullCapture): JsonObject? =
  runCatching {
    Json.parseToJsonElement(capture.bytes().decodeToString(throwOnInvalidSequence = true)).jsonObject
  }.getOrNull()

private fun isOptionalStringFieldValid(
  body: JsonObject,
  key: String,
): Boolean {
  val element = body[key] ?: return true
  return element is JsonPrimitive && element.isString
}

internal fun isPriorityGapCapture(
  capture: WebullCapture,
  prioritySymbols: Set<String>,
): Boolean {
  val body = parseGapBody(capture) ?: return true
  val channelElement = body["channel"] as? JsonPrimitive ?: return true
  if (!channelElement.isString) return true
  if (
    !isOptionalStringFieldValid(body, "sessionId") ||
    !isOptionalStringFieldValid(body, "reason") ||
    !isOptionalStringFieldValid(body, "scope")
  ) {
    return true
  }
  val channel = channelElement.content
  if (channel != "bars" && channel != "mqtt") return false
  val symbolsElement = body["symbols"] ?: return true
  val symbolsArray = symbolsElement as? JsonArray ?: return true
  val symbols = mutableListOf<String>()
  for (item in symbolsArray) {
    val primitive = item as? JsonPrimitive ?: return true
    if (!primitive.isString || !isValidWebullSymbol(primitive.content)) return true
    symbols += primitive.content
  }
  return symbols.any { it in prioritySymbols }
}

internal fun gapLossScope(capture: WebullCapture): PriorityLossScope {
  val body = parseGapBody(capture) ?: return PriorityLossScope.BOTH
  val channelElement = body["channel"] as? JsonPrimitive ?: return PriorityLossScope.BOTH
  if (!channelElement.isString) return PriorityLossScope.BOTH
  if (
    !isOptionalStringFieldValid(body, "sessionId") ||
    !isOptionalStringFieldValid(body, "reason") ||
    !isOptionalStringFieldValid(body, "scope")
  ) {
    return PriorityLossScope.BOTH
  }
  val symbolsElement = body["symbols"]
  if (symbolsElement != null) {
    val symbolsArray = symbolsElement as? JsonArray ?: return PriorityLossScope.BOTH
    if (symbolsArray.any { it !is JsonPrimitive || !it.isString || !isValidWebullSymbol(it.content) }) {
      return PriorityLossScope.BOTH
    }
  }
  return when (channelElement.content) {
    "mqtt" -> PriorityLossScope.MQTT
    "bars" -> PriorityLossScope.BARS
    else -> PriorityLossScope.BOTH
  }
}

internal class WebullPublisher(
  private val topic: String,
  private val producer: Producer<String, String>,
  private val progress: WebullProgress,
  priorityTopic: String? = null,
  private val prioritySymbols: Set<String> = emptySet(),
  private val priorityProducer: Producer<String, String> = producer,
  private val priorityQueueCapacity: Int = DEFAULT_PRIORITY_QUEUE_CAPACITY,
  private val ackTimeoutMs: Long = DEFAULT_ACK_TIMEOUT_MS,
  private val retryDelayMs: Long = DEFAULT_RETRY_DELAY_MS,
  private val priorityShutdownDrainTimeoutMs: Long = DEFAULT_PRIORITY_SHUTDOWN_DRAIN_TIMEOUT_MS,
) {
  init {
    require(priorityQueueCapacity >= 1) { "priorityQueueCapacity must be positive" }
  }

  private val resolvedPriorityTopic: String? = priorityTopic?.takeIf { it.isNotBlank() && it != topic }

  // The preceding publisher retained 16 queued captures and one waiting for Kafka.
  private val accepted = Semaphore(17)
  private val input =
    Channel<WebullCapture>(16, onUndeliveredElement = {
      progress.received.decrementAndGet()
      accepted.release()
    })

  private val priorityLock = Any()
  private val priorityQueue = ArrayDeque<PriorityWork>(priorityQueueCapacity)
  private var preOverflowCount: Int = 0
  private var priorityInFlight: PriorityWork? = null
  private var overflowBarsDropped: Long = 0L
  private var overflowMqttDropped: Long = 0L
  private val pendingOverflowBarsKeys = ArrayDeque<String>()
  private var pendingOverflowBarsCount: Long = 0L
  private val pendingOverflowMqttKeys = ArrayDeque<String>()
  private var pendingOverflowMqttCount: Long = 0L
  private var priorityClosed: Boolean = false
  private val prioritySignal = Channel<Unit>(Channel.CONFLATED)

  suspend fun enqueue(capture: WebullCapture) {
    accepted.acquire()
    progress.received.incrementAndGet()
    input.send(capture)
  }

  fun close() {
    input.close()
  }

  private data class PriorityWork(
    val capture: WebullCapture,
    val record: ProducerRecord<String, String>,
    val metricChannel: String,
    val lossScope: PriorityLossScope,
    val syntheticOverflowChannel: String? = null,
    val syntheticOverflowCount: Long = 0L,
  )

  private fun priorityWorkFor(
    capture: WebullCapture,
    parsed: WebullPayload?,
    encoded: String,
  ): PriorityWork? {
    val targetTopic = resolvedPriorityTopic ?: return null
    val metricChannel = parsed?.channel ?: "malformed"
    val (key, lossScope) =
      when (val source = capture.source) {
        is WebullSource.Mqtt -> {
          if (source.topic != "quote" && source.topic != "tick") return null
          val key =
            if (parsed != null) {
              parsed.observations.firstOrNull { it.symbol in prioritySymbols }?.symbol ?: return null
            } else {
              val peeked = peekWebullMqttSymbol(capture)
              if (peeked != null && peeked !in prioritySymbols) return null
              peeked ?: "control"
            }
          key to PriorityLossScope.MQTT
        }
        is WebullSource.Http -> {
          if (source.endpoint != WEBULL_BARS_PATH) return null
          val validRequested =
            source.requestedSymbols.size in 1..20 &&
              source.requestedSymbols.all(::isValidWebullSymbol) &&
              source.requestedSymbols.distinct().size == source.requestedSymbols.size
          val hasPriority =
            source.requestedSymbols.any { it in prioritySymbols } ||
              parsed?.observations?.any { it.symbol in prioritySymbols } == true
          if (validRequested && !hasPriority) return null
          val key =
            parsed?.observations?.firstOrNull { it.symbol in prioritySymbols }?.symbol
              ?: source.requestedSymbols.firstOrNull { it in prioritySymbols }
              ?: "control"
          key to PriorityLossScope.BARS
        }
        is WebullSource.Collector -> {
          if (source.operation != "gap") return null
          if (!isPriorityGapCapture(capture, prioritySymbols)) return null
          "control" to gapLossScope(capture)
        }
      }
    return PriorityWork(
      capture = capture,
      record = ProducerRecord(targetTopic, key, encoded),
      metricChannel = metricChannel,
      lossScope = lossScope,
    )
  }

  private fun overflowGapKeys(): List<String> = if (prioritySymbols.isEmpty()) listOf("control") else prioritySymbols.sorted()

  private fun syntheticOverflowGapWork(
    targetTopic: String,
    channel: String,
    key: String,
    droppedCount: Long,
  ): PriorityWork {
    val gapSymbols =
      when {
        prioritySymbols.isEmpty() -> null
        channel == "mqtt" -> listOf(key)
        else -> prioritySymbols.sorted()
      }
    val body =
      buildJsonObject {
        put("channel", channel)
        put("reason", "priority_buffer_overflow")
        put("scope", "priority_topic")
        put("droppedCaptures", droppedCount)
        if (gapSymbols != null) {
          put("symbols", JsonArray(gapSymbols.map(::JsonPrimitive)))
        }
      }.toString().toByteArray()
    val capture = webullCapture(WebullSource.Collector("gap"), body)
    val encoded = encodeWebullCapture(capture)
    return PriorityWork(
      capture = capture,
      record = ProducerRecord(targetTopic, key, encoded),
      metricChannel = "gap",
      lossScope = if (channel == "mqtt") PriorityLossScope.MQTT else PriorityLossScope.BARS,
      syntheticOverflowChannel = channel,
      syntheticOverflowCount = droppedCount,
    )
  }

  private fun offerPriority(
    targetTopic: String,
    work: PriorityWork,
  ) {
    var logFreshOverflow = false
    synchronized(priorityLock) {
      val hasActiveDrops = overflowBarsDropped > 0L || overflowMqttDropped > 0L
      val hasPendingGapKeys = pendingOverflowBarsKeys.isNotEmpty() || pendingOverflowMqttKeys.isNotEmpty()
      if (!hasActiveDrops && !hasPendingGapKeys && preOverflowCount == 0 && priorityQueue.size < priorityQueueCapacity) {
        priorityQueue.addLast(work)
        prioritySignal.trySend(Unit)
        return
      }
      logFreshOverflow = !hasActiveDrops && !hasPendingGapKeys
      preOverflowCount = priorityQueue.size
      when (work.lossScope) {
        PriorityLossScope.BARS -> overflowBarsDropped++
        PriorityLossScope.MQTT -> overflowMqttDropped++
        PriorityLossScope.BOTH -> {
          overflowBarsDropped++
          overflowMqttDropped++
        }
      }
    }
    progress.priorityDropped.incrementAndGet()
    Metrics.registry.counter("webull_priority_dropped_total", "channel", work.metricChannel).increment()
    if (logFreshOverflow) {
      logEvent(
        "webull.priority.overflow",
        mapOf(
          "topic" to targetTopic,
          "channel" to work.metricChannel,
          "captureId" to work.capture.captureId,
        ),
      )
    }
  }

  private fun pollPriorityWork(targetTopic: String): PriorityWork? =
    synchronized(priorityLock) {
      val item =
        when {
          preOverflowCount > 0 -> {
            preOverflowCount--
            priorityQueue.removeFirstOrNull()
          }
          pendingOverflowBarsKeys.isNotEmpty() || overflowBarsDropped > 0L -> {
            if (pendingOverflowBarsKeys.isEmpty()) {
              pendingOverflowBarsCount = overflowBarsDropped
              overflowBarsDropped = 0L
              pendingOverflowBarsKeys.addAll(overflowGapKeys())
            }
            val key = pendingOverflowBarsKeys.removeFirst()
            syntheticOverflowGapWork(targetTopic, "bars", key, pendingOverflowBarsCount)
          }
          pendingOverflowMqttKeys.isNotEmpty() || overflowMqttDropped > 0L -> {
            if (pendingOverflowMqttKeys.isEmpty()) {
              pendingOverflowMqttCount = overflowMqttDropped
              overflowMqttDropped = 0L
              pendingOverflowMqttKeys.addAll(overflowGapKeys())
            }
            val key = pendingOverflowMqttKeys.removeFirst()
            syntheticOverflowGapWork(targetTopic, "mqtt", key, pendingOverflowMqttCount)
          }
          else -> priorityQueue.removeFirstOrNull()
        }
      if (item != null) {
        priorityInFlight = item
      }
      item
    }

  private fun isPriorityDrainedAndClosed(): Boolean =
    synchronized(priorityLock) {
      priorityClosed &&
        priorityQueue.isEmpty() &&
        overflowBarsDropped == 0L &&
        overflowMqttDropped == 0L &&
        pendingOverflowBarsKeys.isEmpty() &&
        pendingOverflowMqttKeys.isEmpty()
    }

  private fun closePriority() {
    synchronized(priorityLock) {
      priorityClosed = true
      prioritySignal.trySend(Unit)
    }
  }

  private fun abandonRemainingPriorityWork(): Long =
    synchronized(priorityLock) {
      val queuedNonSynthetic = priorityQueue.count { it.syntheticOverflowChannel == null }.toLong()
      val inFlightNonSynthetic = if (priorityInFlight?.syntheticOverflowChannel == null && priorityInFlight != null) 1L else 0L
      priorityQueue.clear()
      preOverflowCount = 0
      priorityInFlight = null
      overflowBarsDropped = 0L
      overflowMqttDropped = 0L
      pendingOverflowBarsKeys.clear()
      pendingOverflowBarsCount = 0L
      pendingOverflowMqttKeys.clear()
      pendingOverflowMqttCount = 0L
      queuedNonSynthetic + inFlightNonSynthetic
    }

  private suspend fun send(
    targetProducer: Producer<String, String>,
    record: ProducerRecord<String, String>,
    isPriority: Boolean,
  ): CompletableDeferred<Result<Unit>> {
    val delivered = CompletableDeferred<Result<Unit>>()
    val started = System.nanoTime()
    val timerName = if (isPriority) "webull_priority_kafka_ack_seconds" else "webull_kafka_ack_seconds"
    try {
      runInterruptible(Dispatchers.IO) {
        targetProducer.send(record) { _, failure ->
          Metrics.registry
            .timer(timerName, "outcome", if (failure == null) "success" else "failure")
            .record(Duration.ofNanos(System.nanoTime() - started))
          delivered.complete(if (failure == null) Result.success(Unit) else Result.failure(failure))
        }
      }
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (failure: Exception) {
      delivered.complete(Result.failure(failure))
    }
    return delivered
  }

  suspend fun publish(): Unit =
    coroutineScope {
      val priorityTopic = resolvedPriorityTopic
      val priorityWorker: Job? = priorityTopic?.let { launch { runPriorityWorker(it) } }
      var normalCompletion = false
      try {
        coroutineScope {
          for (capture in input) {
            val parsed = runCatching { inspectWebullCapture(capture) }.getOrNull()
            val encoded = encodeWebullCapture(capture)
            val key = parsed?.observations?.firstOrNull()?.symbol ?: "control"
            val primaryRecord = ProducerRecord(topic, key, encoded)
            val primaryAttempt = send(producer, primaryRecord, isPriority = false)
            val priorityWork = priorityWorkFor(capture, parsed, encoded)
            if (priorityTopic != null && priorityWork != null) {
              offerPriority(priorityTopic, priorityWork)
            }
            launch { acknowledgePrimary(capture, parsed, primaryRecord, primaryAttempt) }
          }
        }
        normalCompletion = true
      } finally {
        if (priorityTopic != null && priorityWorker != null) {
          closePriority()
          withContext(NonCancellable) {
            val drained =
              if (normalCompletion) {
                withTimeoutOrNull(priorityShutdownDrainTimeoutMs) {
                  priorityWorker.join()
                  true
                } ?: false
              } else {
                false
              }
            if (!drained) {
              priorityWorker.cancelAndJoin()
              val remaining = abandonRemainingPriorityWork()
              if (remaining > 0L) {
                progress.priorityDropped.addAndGet(remaining)
                Metrics.registry.counter("webull_priority_dropped_total", "channel", "shutdown").increment(remaining.toDouble())
                logEvent(
                  "webull.priority.shutdown.incomplete",
                  mapOf(
                    "topic" to priorityTopic,
                    "droppedCaptures" to remaining.toString(),
                  ),
                )
              }
            }
          }
        }
      }
    }

  private suspend fun acknowledgePrimary(
    capture: WebullCapture,
    payload: WebullPayload?,
    record: ProducerRecord<String, String>,
    firstAttempt: CompletableDeferred<Result<Unit>>,
  ) {
    acknowledgeTarget(capture, record, firstAttempt, isPriority = false)
    progress.record(capture, payload)
    val channel = payload?.channel ?: "malformed"
    Metrics.registry.counter("webull_captures_total", "channel", channel).increment()
    accepted.release()
  }

  private suspend fun runPriorityWorker(targetTopic: String) {
    while (true) {
      val work = pollPriorityWork(targetTopic)
      if (work == null) {
        if (isPriorityDrainedAndClosed()) return
        prioritySignal.receive()
        continue
      }
      val attempt = send(priorityProducer, work.record, isPriority = true)
      acknowledgeTarget(work.capture, work.record, attempt, isPriority = true)
      // Only clear in-flight after acknowledgement so shutdown abandonment counts unacknowledged work.
      synchronized(priorityLock) {
        if (priorityInFlight === work) priorityInFlight = null
      }
      progress.priorityAcknowledged.incrementAndGet()
      Metrics.registry.counter("webull_priority_captures_total", "channel", work.metricChannel).increment()
      if (work.syntheticOverflowChannel != null) {
        progress.priorityOverflowGaps.incrementAndGet()
        Metrics.registry.counter("webull_priority_overflow_gaps_total", "channel", work.syntheticOverflowChannel).increment()
        logEvent(
          "webull.priority.overflow.gap",
          mapOf(
            "topic" to targetTopic,
            "channel" to work.syntheticOverflowChannel,
            "droppedCaptures" to work.syntheticOverflowCount.toString(),
          ),
        )
      }
    }
  }

  private suspend fun acknowledgeTarget(
    capture: WebullCapture,
    record: ProducerRecord<String, String>,
    firstAttempt: CompletableDeferred<Result<Unit>>,
    isPriority: Boolean,
  ) {
    val targetProducer = if (isPriority) priorityProducer else producer
    var attempt = firstAttempt
    while (true) {
      try {
        val result = withTimeoutOrNull(ackTimeoutMs) { attempt.await() } ?: throw TimeoutException("Webull Kafka acknowledgement expired")
        result.getOrThrow()
        return
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (failure: Exception) {
        if (isPriority) {
          progress.priorityKafkaFailures.incrementAndGet()
        } else {
          progress.kafkaFailures.incrementAndGet()
        }
        logEvent(
          "webull.kafka.retry",
          mapOf(
            "topic" to record.topic(),
            "errorClass" to failure.javaClass.simpleName,
            "captureId" to capture.captureId,
          ),
        )
        delay(retryDelayMs)
        attempt = send(targetProducer, record, isPriority)
      }
    }
  }
}
