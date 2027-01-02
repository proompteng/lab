package ai.proompteng.dorvud.ws

import io.ktor.client.HttpClient
import io.ktor.client.plugins.ClientRequestException
import io.ktor.client.plugins.ServerResponseException
import io.ktor.client.plugins.expectSuccess
import io.ktor.client.request.HttpRequestBuilder
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.statement.bodyAsText
import io.ktor.http.Headers
import io.ktor.http.HttpHeaders
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.io.IOException
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicInteger

internal enum class RestRequestPriority {
  REALTIME,
  BACKFILL,
}

internal fun alpacaRestFailureBackoffMs(
  consecutiveFailures: Int,
  baseMs: Long = 1_000L,
  maxMs: Long = 15_000L,
): Long {
  if (consecutiveFailures <= 0) return 0L
  val shift = (consecutiveFailures - 1).coerceAtMost(10)
  return minOf(maxMs, baseMs * (1L shl shift))
}

private const val DEFAULT_GLOBAL_PACING_MS = 320L
private const val DEFAULT_REALTIME_PACING_MS = 500L
private const val DEFAULT_BACKFILL_PACING_MS = 500L
private const val MAX_REALTIME_BACKFILL_YIELDS = 2
private const val REALTIME_YIELD_MS = 25L

internal class AlpacaRestClient(
  private val config: ForwarderConfig,
  private val client: HttpClient,
  private val nowMs: () -> Long = { System.currentTimeMillis() },
  private val baseFailureBackoffMs: Long = 1_000L,
  private val maxFailureBackoffMs: Long = 15_000L,
  private val globalPacingMs: Long = DEFAULT_GLOBAL_PACING_MS,
  private val realtimePacingMs: Long = DEFAULT_REALTIME_PACING_MS,
  private val backfillPacingMs: Long = DEFAULT_BACKFILL_PACING_MS,
  private val sleep: suspend (Long) -> Unit = { delay(it) },
) {
  private val requests = Mutex()
  private val realtimeInFlight = Semaphore(3)
  private val backfillInFlight = Semaphore(1)
  private val backfillWaiters = AtomicInteger(0)
  private var globalPacingUntilMs = 0L
  private var realtimePacingUntilMs = 0L
  private var backfillPacingUntilMs = 0L
  private var providerBackoffUntilMs = 0L
  private var failureBackoffUntilMs = 0L
  private var consecutiveTransportFailures = 0
  private var recoveryProbeDone: CompletableDeferred<Unit>? = null

  suspend fun get(
    url: String,
    priority: RestRequestPriority = RestRequestPriority.REALTIME,
    configure: HttpRequestBuilder.() -> Unit,
  ): String =
    when (priority) {
      RestRequestPriority.REALTIME -> realtimeInFlight.withPermit { getWithPriority(url, priority, configure) }
      RestRequestPriority.BACKFILL -> backfillInFlight.withPermit { getWithPriority(url, priority, configure) }
    }

  private suspend fun getWithPriority(
    url: String,
    priority: RestRequestPriority,
    configure: HttpRequestBuilder.() -> Unit,
  ): String {
    var activeProbe: CompletableDeferred<Unit>? = null
    if (priority == RestRequestPriority.BACKFILL) {
      backfillWaiters.incrementAndGet()
    }
    try {
      var realtimeYields = 0
      while (true) {
        var waitMs = 0L
        var pendingProbe: CompletableDeferred<Unit>? = null
        requests.withLock {
          val existingProbe = recoveryProbeDone
          if (existingProbe != null) {
            pendingProbe = existingProbe
          } else {
            val now = nowMs()
            val sharedBackoffUntilMs = maxOf(globalPacingUntilMs, providerBackoffUntilMs, failureBackoffUntilMs)
            val backfillReadyNow =
              priority == RestRequestPriority.REALTIME &&
                backfillWaiters.get() > 0 &&
                now >= maxOf(sharedBackoffUntilMs, backfillPacingUntilMs)
            if (backfillReadyNow && realtimeYields < MAX_REALTIME_BACKFILL_YIELDS) {
              realtimeYields++
              waitMs = REALTIME_YIELD_MS
            } else {
              val lanePacingUntilMs =
                when (priority) {
                  RestRequestPriority.REALTIME -> realtimePacingUntilMs
                  RestRequestPriority.BACKFILL -> backfillPacingUntilMs
                }
              val nextAllowedAtMs = maxOf(sharedBackoffUntilMs, lanePacingUntilMs)
              if (now >= nextAllowedAtMs) {
                globalPacingUntilMs = now + globalPacingMs
                when (priority) {
                  RestRequestPriority.REALTIME -> realtimePacingUntilMs = now + realtimePacingMs
                  RestRequestPriority.BACKFILL -> backfillPacingUntilMs = now + backfillPacingMs
                }
                if (consecutiveTransportFailures > 0) {
                  // Keep recovery probes exclusive until the request finishes, even if it exceeds the backoff window.
                  activeProbe = CompletableDeferred<Unit>().also { recoveryProbeDone = it }
                }
              } else {
                waitMs = nextAllowedAtMs - now
              }
            }
          }
        }
        val probeToAwait = pendingProbe
        if (probeToAwait != null) {
          probeToAwait.await()
          continue
        }
        if (waitMs == 0L) break
        sleep(waitMs)
      }
    } finally {
      if (priority == RestRequestPriority.BACKFILL) {
        backfillWaiters.decrementAndGet()
      }
    }
    // Reserve dispatch capacity before HTTP. A slow quote must not hold a completed bar behind its response.
    var dispatched = false
    return try {
      dispatched = true
      withTimeoutOrNull(10_000) {
        val response =
          client.get(url) {
            configure()
            expectSuccess = false
            header("APCA-API-KEY-ID", config.alpacaKeyId)
            header("APCA-API-SECRET-KEY", config.alpacaSecretKey)
          }
        alpacaRestResumeAtMs(response.status.value, response.headers, nowMs())?.let { resumeAt ->
          requests.withLock { providerBackoffUntilMs = maxOf(providerBackoffUntilMs, resumeAt) }
        }
        val body = response.bodyAsText()
        when (response.status.value) {
          in 200..299 -> {
            requests.withLock {
              consecutiveTransportFailures = 0
              failureBackoffUntilMs = 0L
            }
            body
          }
          in 500..599 -> throw ServerResponseException(response, body)
          else -> {
            requests.withLock {
              consecutiveTransportFailures = 0
              failureBackoffUntilMs = 0L
            }
            throw ClientRequestException(response, body)
          }
        }
      } ?: throw TimeoutException("Alpaca REST request timed out")
    } catch (error: ServerResponseException) {
      recordTransportFailure()
      throw error
    } catch (error: TimeoutException) {
      recordTransportFailure()
      throw error
    } catch (error: IOException) {
      recordTransportFailure()
      throw error
    } catch (error: TimeoutCancellationException) {
      if (dispatched) recordTransportFailure()
      throw error
    } finally {
      val completedProbe = activeProbe
      if (completedProbe != null) {
        withContext(NonCancellable) {
          requests.withLock {
            if (recoveryProbeDone === completedProbe) {
              recoveryProbeDone = null
            }
          }
          completedProbe.complete(Unit)
        }
      }
    }
  }

  private suspend fun recordTransportFailure() {
    withContext(NonCancellable) {
      requests.withLock {
        consecutiveTransportFailures = (consecutiveTransportFailures + 1).coerceAtMost(10)
        val backoffMs =
          alpacaRestFailureBackoffMs(consecutiveTransportFailures, baseFailureBackoffMs, maxFailureBackoffMs)
        failureBackoffUntilMs = maxOf(failureBackoffUntilMs, nowMs() + backoffMs)
      }
    }
  }
}

internal fun alpacaRestResumeAtMs(
  status: Int,
  headers: Headers,
  now: Long,
): Long? {
  val retry = headers[HttpHeaders.RetryAfter]
  val exhausted = headers["X-RateLimit-Remaining"]?.toLongOrNull()?.let { it <= 0 } == true
  if (status != 429 && !exhausted && !(status >= 400 && retry != null)) return null
  val retryAt =
    retry?.toLongOrNull()?.takeIf { it >= 0 && it <= (Long.MAX_VALUE - now) / 1000 }?.let { now + it * 1000 }
      ?: retry?.let { runCatching { ZonedDateTime.parse(it, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant().toEpochMilli() }.getOrNull() }
  val resetAt = headers["X-RateLimit-Reset"]?.toLongOrNull()?.takeIf { it in 0..(Long.MAX_VALUE / 1000 - 1) }?.let { (it + 1) * 1000 }
  return listOfNotNull(retryAt, resetAt).filter { it >= now }.maxOrNull() ?: (now + 60_000)
}
