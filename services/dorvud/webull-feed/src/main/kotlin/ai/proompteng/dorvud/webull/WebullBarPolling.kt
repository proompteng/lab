package ai.proompteng.dorvud.webull

import ai.proompteng.dorvud.platform.webullProviderInstant
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.time.Duration
import java.time.Instant
import java.time.temporal.ChronoUnit

internal const val WEBULL_PRIORITY_INITIAL_POLL_OFFSET_MS = 1_000L
internal val WEBULL_PRIORITY_RETRY_OFFSETS_MS = longArrayOf(2_500L, 5_000L, 8_000L)
internal const val WEBULL_PRIORITY_AVAILABILITY_WINDOW_MS = 10_000L

internal fun observedClosedBarSymbols(
  response: JsonObject,
  cutoff: Instant,
): Set<String> {
  val targetBarStart = cutoff.minus(1, ChronoUnit.MINUTES)
  val groups = response["result"] as? JsonArray ?: return emptySet()
  val observed = mutableSetOf<String>()
  for (groupElement in groups) {
    val group = groupElement as? JsonObject ?: continue
    val symbol = (group["symbol"] as? JsonPrimitive)?.content?.takeIf { it.isNotBlank() } ?: continue
    val bars = group["result"] as? JsonArray ?: continue
    val hasJustClosedBar =
      bars.any { barElement ->
        val timeText = ((barElement as? JsonObject)?.get("time") as? JsonPrimitive)?.content ?: return@any false
        webullProviderInstant(timeText) == targetBarStart
      }
    if (hasJustClosedBar) observed += symbol
  }
  return observed
}

internal fun webullCatalogSweepGap(
  previousSweep: Instant?,
  startedAt: Instant,
  catalogId: String,
  backgroundSymbols: List<String>,
): JsonObject? {
  val recoveredFrom = startedAt.minus(5, ChronoUnit.MINUTES)
  if (previousSweep == null || previousSweep >= recoveredFrom || backgroundSymbols.isEmpty()) return null
  return buildJsonObject {
    put("channel", "bars")
    put("reason", "bounded_recovery_window_exceeded")
    put("scope", "catalog_sweep")
    put("from", previousSweep.toString())
    put("to", recoveredFrom.toString())
    put("catalogId", catalogId)
    put("symbols", buildJsonArray { backgroundSymbols.forEach { add(JsonPrimitive(it)) } })
  }
}

internal suspend fun pollWebullBars(
  symbols: List<String>,
  prioritySymbols: List<String>,
  collect: suspend (List<String>, Instant) -> Set<String>,
  sweepStarted: suspend (Instant, List<String>) -> Unit,
  sweepCompleted: suspend () -> Unit,
  pause: suspend (Long) -> Unit = { delay(it) },
  clock: () -> Instant = { Instant.now() },
): Unit =
  coroutineScope {
    val listed = symbols.toSet()
    val priority = prioritySymbols.filter { it in listed }.distinct()
    val prioritySet = priority.toSet()
    val background = symbols.filter { it !in prioritySet }
    if (priority.isNotEmpty()) {
      launch(start = CoroutineStart.UNDISPATCHED) {
        var targetMinute = clock().truncatedTo(ChronoUnit.MINUTES)
        while (isActive) {
          val initialDue = targetMinute.plusMillis(WEBULL_PRIORITY_INITIAL_POLL_OFFSET_MS)
          val initialWait = Duration.between(clock(), initialDue).toMillis()
          if (initialWait > 0) pause(initialWait)

          val minuteAfterWait = clock().truncatedTo(ChronoUnit.MINUTES)
          if (minuteAfterWait > targetMinute) {
            targetMinute = minuteAfterWait
            continue
          }

          val missing = priority.toMutableList()
          var rolledOver = false

          suspend fun pollMissing(): Boolean {
            for (batch in missing.toList().chunked(MAX_WEBULL_BAR_SYMBOLS)) {
              val currentMinute = clock().truncatedTo(ChronoUnit.MINUTES)
              if (currentMinute > targetMinute) {
                targetMinute = currentMinute
                return true
              }
              val observed = collect(batch, targetMinute)
              missing.removeAll(observed)
            }
            return false
          }

          rolledOver = pollMissing()
          if (rolledOver) continue

          if (missing.isNotEmpty()) {
            val availabilityDeadline = targetMinute.plusMillis(WEBULL_PRIORITY_AVAILABILITY_WINDOW_MS)
            for (retryOffsetMs in WEBULL_PRIORITY_RETRY_OFFSETS_MS) {
              if (missing.isEmpty()) break
              val now = clock()
              val nowMinute = now.truncatedTo(ChronoUnit.MINUTES)
              if (nowMinute > targetMinute) {
                targetMinute = nowMinute
                rolledOver = true
                break
              }
              if (!now.isBefore(availabilityDeadline)) break
              val retryDue = targetMinute.plusMillis(retryOffsetMs)
              val retryWait = Duration.between(now, retryDue).toMillis()
              if (retryWait > 0) pause(retryWait)
              val afterPauseMinute = clock().truncatedTo(ChronoUnit.MINUTES)
              if (afterPauseMinute > targetMinute) {
                targetMinute = afterPauseMinute
                rolledOver = true
                break
              }
              rolledOver = pollMissing()
              if (rolledOver) break
            }
            if (rolledOver) continue
          }

          val finishedMinute = clock().truncatedTo(ChronoUnit.MINUTES)
          targetMinute = if (finishedMinute > targetMinute) finishedMinute else targetMinute.plus(1, ChronoUnit.MINUTES)
        }
      }
    }
    while (isActive) {
      val started = clock().truncatedTo(ChronoUnit.MINUTES)
      sweepStarted(started, background)
      for (batch in background.chunked(MAX_WEBULL_BAR_SYMBOLS)) {
        collect(batch, clock().truncatedTo(ChronoUnit.MINUTES))
      }
      sweepCompleted()
      val remaining = Duration.between(clock(), started.plus(1, ChronoUnit.MINUTES)).toMillis()
      if (remaining > 0) pause(remaining)
    }
  }
