package ai.proompteng.dorvud.webull

import ai.proompteng.dorvud.platform.Metrics
import ai.proompteng.dorvud.platform.WEBULL_BARS_PATH
import ai.proompteng.dorvud.platform.WebullCapture
import ai.proompteng.dorvud.platform.WebullPayload
import ai.proompteng.dorvud.platform.WebullSource
import ai.proompteng.dorvud.platform.encodeWebullCapture
import ai.proompteng.dorvud.platform.inspectWebullCapture
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.apache.kafka.clients.producer.Producer
import org.apache.kafka.clients.producer.ProducerRecord
import java.time.Duration
import java.util.concurrent.TimeoutException

internal fun isPriorityGapCapture(
  capture: WebullCapture,
  prioritySymbols: Set<String>,
): Boolean {
  val body =
    runCatching { Json.parseToJsonElement(capture.bytes().decodeToString(throwOnInvalidSequence = true)).jsonObject }
      .getOrNull() ?: return true
  val channel = (body["channel"] as? JsonPrimitive)?.content
  if (channel != "bars" && channel != "mqtt") return false
  val symbolsElement = body["symbols"] ?: return true
  val symbols = (symbolsElement as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.content } ?: return true
  return symbols.any { it in prioritySymbols }
}

internal class WebullPublisher(
  private val topic: String,
  private val producer: Producer<String, String>,
  private val progress: WebullProgress,
  priorityTopic: String? = null,
  private val prioritySymbols: Set<String> = emptySet(),
) {
  private val resolvedPriorityTopic: String? = priorityTopic?.takeIf { it.isNotBlank() && it != topic }

  // The preceding publisher retained 16 queued captures and one waiting for Kafka.
  private val accepted = Semaphore(17)
  private val input =
    Channel<WebullCapture>(16, onUndeliveredElement = {
      progress.received.decrementAndGet()
      accepted.release()
    })

  suspend fun enqueue(capture: WebullCapture) {
    accepted.acquire()
    progress.received.incrementAndGet()
    input.send(capture)
  }

  fun close() {
    input.close()
  }

  private data class TargetAttempt(
    val record: ProducerRecord<String, String>,
    val firstAttempt: CompletableDeferred<Result<Unit>>,
  )

  private data class Publication(
    val capture: WebullCapture,
    val payload: WebullPayload?,
    val primary: TargetAttempt,
    val priority: TargetAttempt?,
  )

  private fun priorityRecordFor(
    capture: WebullCapture,
    parsed: WebullPayload?,
    encoded: String,
  ): ProducerRecord<String, String>? {
    val targetTopic = resolvedPriorityTopic ?: return null
    val key =
      when (val source = capture.source) {
        is WebullSource.Mqtt -> {
          if (source.topic != "quote" && source.topic != "tick") return null
          parsed?.observations?.firstOrNull { it.symbol in prioritySymbols }?.symbol ?: return null
        }
        is WebullSource.Http -> {
          if (source.endpoint != WEBULL_BARS_PATH) return null
          val hasPriority =
            source.requestedSymbols.any { it in prioritySymbols } ||
              parsed?.observations?.any { it.symbol in prioritySymbols } == true
          if (!hasPriority) return null
          parsed?.observations?.firstOrNull { it.symbol in prioritySymbols }?.symbol
            ?: source.requestedSymbols.firstOrNull { it in prioritySymbols }
            ?: "control"
        }
        is WebullSource.Collector -> {
          if (source.operation != "gap") return null
          if (!isPriorityGapCapture(capture, prioritySymbols)) return null
          "control"
        }
      }
    return ProducerRecord(targetTopic, key, encoded)
  }

  private suspend fun send(record: ProducerRecord<String, String>): CompletableDeferred<Result<Unit>> {
    val delivered = CompletableDeferred<Result<Unit>>()
    val started = System.nanoTime()
    try {
      runInterruptible(Dispatchers.IO) {
        producer.send(record) { _, failure ->
          Metrics.registry
            .timer("webull_kafka_ack_seconds", "outcome", if (failure == null) "success" else "failure")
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
      for (capture in input) {
        val parsed = runCatching { inspectWebullCapture(capture) }.getOrNull()
        val encoded = encodeWebullCapture(capture)
        val key = parsed?.observations?.firstOrNull()?.symbol ?: "control"
        val primaryRecord = ProducerRecord(topic, key, encoded)
        val priorityRecord = priorityRecordFor(capture, parsed, encoded)
        val publication =
          Publication(
            capture = capture,
            payload = parsed,
            primary = TargetAttempt(primaryRecord, send(primaryRecord)),
            priority = priorityRecord?.let { TargetAttempt(it, send(it)) },
          )
        launch { acknowledge(publication) }
      }
    }

  private suspend fun acknowledge(publication: Publication) {
    coroutineScope {
      val primaryAck = launch { acknowledgeTarget(publication.capture, publication.primary) }
      val priorityAck = publication.priority?.let { launch { acknowledgeTarget(publication.capture, it) } }
      primaryAck.join()
      priorityAck?.join()
    }
    progress.record(publication.capture, publication.payload)
    val channel = publication.payload?.channel ?: "malformed"
    Metrics.registry.counter("webull_captures_total", "channel", channel).increment()
    if (publication.priority != null) {
      Metrics.registry.counter("webull_priority_captures_total", "channel", channel).increment()
    }
    accepted.release()
  }

  private suspend fun acknowledgeTarget(
    capture: WebullCapture,
    target: TargetAttempt,
  ) {
    var attempt = target.firstAttempt
    while (true) {
      try {
        val result = withTimeoutOrNull(70_000) { attempt.await() } ?: throw TimeoutException("Webull Kafka acknowledgement expired")
        result.getOrThrow()
        return
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (failure: Exception) {
        progress.kafkaFailures.incrementAndGet()
        logEvent(
          "webull.kafka.retry",
          mapOf(
            "topic" to target.record.topic(),
            "errorClass" to failure.javaClass.simpleName,
            "captureId" to capture.captureId,
          ),
        )
        delay(5_000)
        attempt = send(target.record)
      }
    }
  }
}
