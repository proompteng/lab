package ai.proompteng.dorvud.ws

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import mu.KotlinLogging
import java.time.Duration
import java.time.Instant
import java.time.temporal.ChronoUnit
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

private val logger = KotlinLogging.logger {}

internal data class BarIdentity(
  val symbol: String,
  val eventAt: Instant,
)

internal data class BarMarketPayload(
  val openBits: Long,
  val highBits: Long,
  val lowBits: Long,
  val closeBits: Long,
  val volumeBits: Long,
  val vwapBits: Long?,
  val tradeCount: Long?,
) {
  fun canonicalKey(): String = "$openBits:$highBits:$lowBits:$closeBits:$volumeBits:${vwapBits ?: "null"}:${tradeCount ?: "null"}"

  companion object {
    fun from(bar: AlpacaBar): BarMarketPayload =
      fromValues(
        open = bar.open,
        high = bar.high,
        low = bar.low,
        close = bar.close,
        volume = bar.volume,
        vwap = bar.vwap,
        tradeCount = bar.tradeCount,
      )

    fun from(bar: AlpacaUpdatedBar): BarMarketPayload =
      fromValues(
        open = bar.open,
        high = bar.high,
        low = bar.low,
        close = bar.close,
        volume = bar.volume,
        vwap = bar.vwap,
        tradeCount = bar.tradeCount,
      )

    private fun normalizeZero(value: Double): Double = if (value == 0.0) 0.0 else value

    private fun fromValues(
      open: Double,
      high: Double,
      low: Double,
      close: Double,
      volume: Double,
      vwap: Double?,
      tradeCount: Long?,
    ): BarMarketPayload =
      BarMarketPayload(
        openBits = normalizeZero(open).toRawBits(),
        highBits = normalizeZero(high).toRawBits(),
        lowBits = normalizeZero(low).toRawBits(),
        closeBits = normalizeZero(close).toRawBits(),
        volumeBits = normalizeZero(volume).toRawBits(),
        vwapBits = vwap?.let { normalizeZero(it).toRawBits() },
        tradeCount = tradeCount,
      )
  }
}

internal data class BarRevision(
  val ingestTs: Instant,
  val partition: Int,
  val offset: Long,
) : Comparable<BarRevision> {
  override fun compareTo(other: BarRevision): Int =
    compareValues(ingestTs, other.ingestTs).takeIf { it != 0 }
      ?: compareValues(partition, other.partition).takeIf { it != 0 }
      ?: compareValues(offset, other.offset)
}

internal data class DeliveredBar(
  val identity: BarIdentity,
  val payload: BarMarketPayload,
  val revision: BarRevision,
)

internal data class BarRecoveryPublication(
  val bar: AlpacaBar,
  val correction: Boolean,
)

internal fun AlpacaBar.toUpdatedBar(): AlpacaUpdatedBar =
  AlpacaUpdatedBar(
    symbol = symbol,
    open = open,
    high = high,
    low = low,
    close = close,
    volume = volume,
    vwap = vwap,
    tradeCount = tradeCount,
    timestamp = timestamp,
  )

internal data class BarRecoveryResult(
  val window: AlpacaBarsBackfillWindow,
  val observed: Int,
  val published: Int,
  val seeded: Int = 0,
  val corrections: Int = 0,
)

// Match the revision order consumed by Flink and Bayn, regardless of acknowledgement order.
internal fun newerBar(
  current: DeliveredBar,
  incoming: DeliveredBar,
): DeliveredBar = if (incoming.revision > current.revision) incoming else current

internal class BarRecovery(
  private val lookback: Duration,
  private val publishBatchSize: Int = 50,
  private val batchPacingMs: Long = 25L,
) {
  init {
    require(publishBatchSize > 0) { "publishBatchSize must be > 0" }
    require(batchPacingMs >= 0) { "batchPacingMs must be >= 0" }
  }

  private data class CompletedScan(
    val at: Instant,
    val fullScanAt: Instant,
    val symbols: Set<String>,
  )

  private data class AcknowledgedBar(
    val values: BarMarketPayload,
    val revision: BarRevision?,
    val generation: Long,
  )

  private data class BarPublishOutcome(
    val identity: BarIdentity,
    val eventAt: Instant,
    val published: Int,
    val correction: Int,
    val raced: Boolean,
  )

  private val stripes = Array(64) { Any() }
  private val generation = AtomicLong(0)
  private val delivered = ConcurrentHashMap<BarIdentity, AcknowledgedBar>()
  private val liveActivity = ConcurrentHashMap<BarIdentity, Long>()
  private val lastRecoveryIngestMs = ConcurrentHashMap<BarIdentity, Long>()
  private val pendingRecheck = ConcurrentHashMap<BarIdentity, Instant>()
  private val lock = Mutex()
  private val seededSymbols = mutableSetOf<String>()

  @Volatile
  private var completed: CompletedScan? = null

  private fun stripeFor(identity: BarIdentity): Any = stripes[(identity.hashCode() and Int.MAX_VALUE) % stripes.size]

  fun prepareLiveBarIngestTs(
    symbol: String,
    eventAt: Instant,
    proposedIngestMs: Long,
  ): Instant {
    val identity = BarIdentity(symbol, eventAt)
    return synchronized(stripeFor(identity)) {
      val gen = generation.incrementAndGet()
      liveActivity.merge(identity, gen, ::maxOf)
      val minIngestMs = lastRecoveryIngestMs[identity]?.let { it + 1L } ?: proposedIngestMs
      Instant.ofEpochMilli(maxOf(proposedIngestMs, minIngestMs))
    }
  }

  fun recordLiveDeliveryStarted(
    symbol: String,
    eventAt: Instant,
  ) {
    val identity = BarIdentity(symbol, eventAt)
    synchronized(stripeFor(identity)) {
      val gen = generation.incrementAndGet()
      liveActivity.merge(identity, gen, ::maxOf)
    }
  }

  fun recordDelivered(
    symbol: String,
    eventAt: Instant,
    values: BarMarketPayload,
    revision: BarRevision? = null,
    live: Boolean = true,
  ) {
    val identity = BarIdentity(symbol, eventAt)
    val gen = generation.incrementAndGet()
    if (live) {
      liveActivity.merge(identity, gen, ::maxOf)
    }
    delivered.compute(identity) { _, existing ->
      if (existing != null && existing.revision != null && revision != null && revision < existing.revision) {
        existing
      } else {
        AcknowledgedBar(
          values = values,
          revision = revision ?: existing?.revision,
          generation = maxOf(gen, existing?.generation ?: 0L),
        )
      }
    }
  }

  fun isFullScanDue(
    now: Instant,
    symbols: Set<String>,
  ): Boolean {
    val previous = completed ?: return true
    return previous.symbols != symbols || !now.isBefore(previous.fullScanAt.plus(Duration.ofHours(1)))
  }

  suspend fun reconcile(
    now: Instant,
    symbols: Set<String>,
    fetch: suspend (AlpacaBarsBackfillWindow) -> List<AlpacaBar>,
    seed: suspend (AlpacaBarsBackfillWindow, Set<String>) -> Collection<DeliveredBar> = { _, _ -> emptyList() },
    publish: suspend (BarRecoveryPublication, (Long) -> Instant?) -> Unit,
  ): BarRecoveryResult =
    lock.withLock {
      require(symbols.isNotEmpty())
      val end = now.truncatedTo(ChronoUnit.MINUTES)
      val earliest = end.minus(lookback)
      delivered.keys.removeIf { it.eventAt < earliest }
      liveActivity.keys.removeIf { it.eventAt < earliest }
      lastRecoveryIngestMs.keys.removeIf { it.eventAt < earliest }
      pendingRecheck.keys.removeIf { it.eventAt < earliest }
      val previous = completed
      val full = previous == null || previous.symbols != symbols || !now.isBefore(previous.fullScanAt.plus(Duration.ofHours(1)))
      val start =
        if (full) {
          earliest
        } else {
          val base = maxOf(earliest, previous.at.minus(Duration.ofMinutes(5)))
          val recheckMin =
            pendingRecheck
              .entries
              .filter { (identity, _) -> identity.symbol in symbols }
              .minOfOrNull { it.value }
          if (recheckMin != null) {
            maxOf(earliest, minOf(base, recheckMin))
          } else {
            base
          }
        }
      val window = AlpacaBarsBackfillWindow(start, end)
      val seeded = seedMissing(window, symbols, seed)
      val fetchGeneration = generation.get()
      val bars =
        fetch(window).filter { bar ->
          require(bar.symbol in symbols) { "bar recovery returned an unrequested symbol" }
          val eventAt = Instant.parse(bar.timestamp)
          require(eventAt == eventAt.truncatedTo(ChronoUnit.MINUTES)) { "bar recovery returned an unaligned minute" }
          eventAt >= start && eventAt < end
        }
      require(bars.map { BarIdentity(it.symbol, Instant.parse(it.timestamp)) }.toSet().size == bars.size) {
        "bar recovery returned duplicate minutes"
      }
      var published = 0
      var corrections = 0
      val ordered = bars.sortedWith(compareBy({ it.timestamp }, { it.symbol }))
      var next = 0
      while (next < ordered.size) {
        currentCoroutineContext().ensureActive()
        val batch = ordered.subList(next, minOf(ordered.size, next + publishBatchSize))
        next += batch.size
        val outcomes =
          coroutineScope {
            batch
              .map { bar ->
                async(start = CoroutineStart.UNDISPATCHED) {
                  val eventAt = Instant.parse(bar.timestamp)
                  val identity = BarIdentity(bar.symbol, eventAt)
                  val liveGen = liveActivity[identity]
                  if (liveGen != null && liveGen > fetchGeneration) {
                    return@async BarPublishOutcome(identity, eventAt, published = 0, correction = 0, raced = true)
                  }
                  val values = BarMarketPayload.from(bar)
                  val current = delivered[identity]
                  if (current != null && current.values == values) {
                    return@async BarPublishOutcome(identity, eventAt, published = 0, correction = 0, raced = false)
                  }
                  val isCorrection = current != null
                  val racedInSend = AtomicBoolean(false)
                  val admitPublish: (Long) -> Instant? = { proposedIngestMs ->
                    val admitted =
                      synchronized(stripeFor(identity)) {
                        val latestLiveGen = liveActivity[identity]
                        if (latestLiveGen != null && latestLiveGen > fetchGeneration) {
                          null
                        } else {
                          lastRecoveryIngestMs.merge(identity, proposedIngestMs, ::maxOf)
                          Instant.ofEpochMilli(proposedIngestMs)
                        }
                      }
                    if (admitted == null) racedInSend.set(true)
                    admitted
                  }
                  publish(BarRecoveryPublication(bar, isCorrection), admitPublish)
                  if (racedInSend.get()) {
                    return@async BarPublishOutcome(identity, eventAt, published = 0, correction = 0, raced = true)
                  }
                  val ackGen = generation.incrementAndGet()
                  delivered.compute(identity) { _, existing ->
                    if (existing == null || existing.generation <= fetchGeneration) {
                      AcknowledgedBar(values, existing?.revision, ackGen)
                    } else {
                      existing
                    }
                  }
                  BarPublishOutcome(identity, eventAt, published = 1, correction = if (isCorrection) 1 else 0, raced = false)
                }
              }.awaitAll()
          }
        for (outcome in outcomes) {
          published += outcome.published
          corrections += outcome.correction
          val liveRaced = outcome.raced || (liveActivity[outcome.identity]?.let { it > fetchGeneration } == true)
          if (liveRaced) {
            pendingRecheck[outcome.identity] = outcome.eventAt
          } else {
            pendingRecheck.remove(outcome.identity)
          }
        }
        if (next < ordered.size && batchPacingMs > 0 && outcomes.any { it.published > 0 }) delay(batchPacingMs)
      }
      completed = CompletedScan(end, if (full) now else previous.fullScanAt, symbols.toSet())
      BarRecoveryResult(window, bars.size, published, seeded, corrections)
    }

  private suspend fun seedMissing(
    window: AlpacaBarsBackfillWindow,
    symbols: Set<String>,
    seed: suspend (AlpacaBarsBackfillWindow, Set<String>) -> Collection<DeliveredBar>,
  ): Int {
    seededSymbols.retainAll(symbols)
    val missing = symbols - seededSymbols
    if (missing.isEmpty()) return 0
    val bars =
      try {
        seed(window, missing)
      } catch (error: CancellationException) {
        throw error
      } catch (error: Exception) {
        logger.warn(error) { "Retained Kafka bars unavailable; continuing provider gap recovery without a seed" }
        return 0
      }
    seededSymbols.addAll(missing)
    val accepted =
      bars.filter { (identity) ->
        identity.symbol in missing && identity.eventAt >= window.start && identity.eventAt < window.end
      }
    for ((identity, payload, revision) in accepted) {
      recordDelivered(identity.symbol, identity.eventAt, payload, revision, live = false)
    }
    return accepted.size
  }
}
