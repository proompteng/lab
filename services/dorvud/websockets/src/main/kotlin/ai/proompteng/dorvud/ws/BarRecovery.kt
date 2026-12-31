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

internal data class BarRecoveryResult(
  val window: AlpacaBarsBackfillWindow,
  val observed: Int,
  val published: Int,
  val seeded: Int = 0,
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

  private val delivered = ConcurrentHashMap<BarIdentity, DeliveredBar>()
  private val lock = Mutex()
  private val seededSymbols = mutableSetOf<String>()

  @Volatile
  private var completed: CompletedScan? = null

  fun recordDelivered(bar: DeliveredBar) {
    delivered.merge(bar.identity, bar, ::newerBar)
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
    publish: suspend (AlpacaBar) -> Unit,
  ): BarRecoveryResult =
    reconcileBatch(now, symbols, fetch, seed) { batch ->
      coroutineScope {
        batch
          .map { bar ->
            async(start = CoroutineStart.UNDISPATCHED) {
              publish(bar)
            }
          }.awaitAll()
      }
    }

  suspend fun reconcileBatch(
    now: Instant,
    symbols: Set<String>,
    fetch: suspend (AlpacaBarsBackfillWindow) -> List<AlpacaBar>,
    seed: suspend (AlpacaBarsBackfillWindow, Set<String>) -> Collection<DeliveredBar> = { _, _ -> emptyList() },
    publishBatch: suspend (List<AlpacaBar>) -> Unit,
  ): BarRecoveryResult =
    lock.withLock {
      require(symbols.isNotEmpty())
      val end = now.truncatedTo(ChronoUnit.MINUTES)
      val earliest = end.minus(lookback)
      delivered.entries.removeIf { (identity, _) -> identity.eventAt < earliest }
      val seededCount = seedMissing(AlpacaBarsBackfillWindow(earliest, end), symbols, seed)
      val previous = completed
      val full = previous == null || previous.symbols != symbols || !now.isBefore(previous.fullScanAt.plus(Duration.ofHours(1)))
      val start = if (full) earliest else maxOf(earliest, previous.at.minus(Duration.ofMinutes(5)))
      val window = AlpacaBarsBackfillWindow(start, end)
      val bars =
        fetch(window).mapNotNull { bar ->
          require(bar.symbol in symbols) { "bar recovery returned an unrequested symbol" }
          val eventAt = Instant.parse(bar.timestamp)
          require(eventAt == eventAt.truncatedTo(ChronoUnit.MINUTES)) { "bar recovery returned an unaligned minute" }
          if (eventAt >= start && eventAt < end) BarIdentity(bar.symbol, eventAt) to bar else null
        }
      require(bars.map { it.first }.toSet().size == bars.size) { "bar recovery returned duplicate minutes" }
      val candidates =
        bars
          .sortedWith(compareBy({ it.first.eventAt }, { it.first.symbol }))
      var published = 0
      var cursor = 0
      while (cursor < candidates.size) {
        currentCoroutineContext().ensureActive()
        val batch = ArrayList<AlpacaBar>(minOf(publishBatchSize, candidates.size - cursor))
        while (cursor < candidates.size && batch.size < publishBatchSize) {
          val (identity, bar) = candidates[cursor++]
          val payload = BarMarketPayload.from(bar)
          val current = delivered[identity]
          // Recheck immediately before each batch so a newer live bar acknowledged during pacing is not overwritten.
          if (current == null || (current.payload != payload && current.revision.ingestTs < now)) {
            batch += bar
          }
        }
        if (batch.isNotEmpty()) {
          publishBatch(batch)
          published += batch.size
          if (batchPacingMs > 0 && cursor < candidates.size) {
            delay(batchPacingMs)
          }
        }
      }
      completed = CompletedScan(end, if (full) now else previous.fullScanAt, symbols.toSet())
      BarRecoveryResult(window, bars.size, published, seededCount)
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
    accepted.forEach(::recordDelivered)
    return accepted.size
  }
}
