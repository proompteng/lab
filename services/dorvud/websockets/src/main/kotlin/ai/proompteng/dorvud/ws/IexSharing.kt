package ai.proompteng.dorvud.ws

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.time.Instant
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.util.ArrayDeque
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicReference

private val DEFAULT_PRIORITY_QUOTE_SYMBOLS: List<String> = listOf("COHR")
private const val DEFAULT_SUPPLEMENTAL_CHUNK_SIZE = 4
private const val DEFAULT_REJECTION_BACKOFF_BASE_MS = 30_000L
private const val DEFAULT_REJECTION_BACKOFF_MAX_MS = 300_000L
internal const val DEFAULT_SUPPLEMENTAL_WS_STALE_MS = 60_000L
internal const val DEFAULT_SUPPLEMENTAL_WS_RESUBSCRIBE_COOLDOWN_MS = 60_000L
internal const val DEFAULT_SUPPLEMENTAL_WS_RESUBSCRIBE_MAX_COOLDOWN_MS = 300_000L
internal const val DEFAULT_SUPPLEMENTAL_WS_MAX_RESUBSCRIBE_ATTEMPTS = 3

/** One connection, fixed primary universe. Extra events stay out of primary readiness checks. */
internal class IexSharing(
  primary: Map<String, Collection<String>>,
  primaryUniverse: Collection<String> = primary.values.flatten(),
  private val includeRelay: Boolean = true,
  priorityQuoteSymbols: Collection<String> = DEFAULT_PRIORITY_QUOTE_SYMBOLS,
  private val nowMs: () -> Long = { System.currentTimeMillis() },
  private val supplementalChunkSize: Int = DEFAULT_SUPPLEMENTAL_CHUNK_SIZE,
  private val rejectionBackoffBaseMs: Long = DEFAULT_REJECTION_BACKOFF_BASE_MS,
  private val rejectionBackoffMaxMs: Long = DEFAULT_REJECTION_BACKOFF_MAX_MS,
) {
  init {
    require(supplementalChunkSize > 0) { "supplementalChunkSize must be > 0" }
    require(rejectionBackoffBaseMs > 0L) { "rejectionBackoffBaseMs must be > 0" }
    require(rejectionBackoffMaxMs >= rejectionBackoffBaseMs) {
      "rejectionBackoffMaxMs must be >= rejectionBackoffBaseMs"
    }
  }

  private sealed interface PendingRequest {
    data object Relay : PendingRequest

    data class Supplemental(
      val channel: String,
      val symbols: List<String>,
      val withinChannelBudget: Boolean,
    ) : PendingRequest

    data class Resubscribe(
      val channels: Map<String, List<String>>,
    ) : PendingRequest
  }

  private class ChannelProbeState {
    val splitQueue = ArrayDeque<Pair<List<String>, Boolean>>()
    val symbolBackoffUntilMs = mutableMapOf<String, Long>()
    val symbolRejectionCount = mutableMapOf<String, Int>()
    var channelBackoffUntilMs: Long = 0L
    var channelBackoffExponent: Int = 0
    var consecutiveSingleRejections: Int = 0
    var admittedInCurrentProbe: Int = 0
  }

  private val plan =
    primary.mapValues { (_, symbols) ->
      symbols.map { it.trim().uppercase() }.filter { it.isNotEmpty() }.toSet()
    }
  private val universe =
    primaryUniverse.map { it.trim().uppercase() }.filter { it.isNotEmpty() }.toSet()
  private val priorityQuotes =
    priorityQuoteSymbols.map { it.trim().uppercase() }.filter { it.isNotEmpty() }.distinct()
  private var requested = false
  private var primaryAckReceived = false
  private var relayComplete = !includeRelay
  private var relayRejected = false
  private var lastAckTrades: Set<String> = emptySet()
  private var lastAckQuotes: Set<String> = emptySet()
  private var lastAckStatuses: Set<String> = emptySet()
  private var lastAckUnique: Set<String> = emptySet()
  private var admittedSupplemental: Map<String, Set<String>> = emptyMap()
  private var inFlight: PendingRequest? = null
  private val probeByChannel =
    mapOf(
      "quotes" to ChannelProbeState(),
      "trades" to ChannelProbeState(),
    )
  var pending = false
    private set
  var relayPending = false
    private set

  fun afterPrimaryAck(): Map<String, List<String>>? {
    if (!includeRelay || requested) return null
    requested = true
    val names = IexRelay.symbols
    if ((names + plan.values.flatten()).size > 30) return null
    val quotes = names + plan["quotes"].orEmpty()
    val trades = names + plan["trades"].orEmpty()
    if (quotes.size + trades.size > 30) return null
    pending = true
    relayPending = true
    inFlight = PendingRequest.Relay
    return listOf("trades", "quotes", "statuses", "lulds")
      .associateWith { (names - plan[it].orEmpty()).toList() }
      .filterValues { it.isNotEmpty() }
  }

  /**
   * Advances supplemental coverage after primary (and optional Aranzal relay) ACK is complete:
   * 1) resume any bisected chunk after a 405 without abandoning surviving symbols,
   * 2) fill remaining `quotes + trades <= 30` headroom (prioritizing priority quotes such as COHR, then trades),
   * 3) probe remaining universe quotes then trades within `unique <= 30` in bounded chunks with retryable backoff.
   */
  fun nextSupplementalRequest(): Map<String, List<String>>? {
    if (!canRequestSupplemental() || pending) return null
    val now = nowMs()

    for (channel in listOf("quotes", "trades")) {
      val split = nextSplitChunk(channel, now) ?: continue
      return dispatchSupplemental(channel, split.first, split.second)
    }

    val channelHeadroom = 30 - (lastAckQuotes.size + lastAckTrades.size)
    if (channelHeadroom > 0) {
      val quoteSelection = selectEligible("quotes", now, limit = channelHeadroom)
      if (quoteSelection.isNotEmpty()) {
        return dispatchSupplemental("quotes", quoteSelection, withinChannelBudget = true)
      }
      val tradeSelection = selectEligible("trades", now, limit = channelHeadroom)
      if (tradeSelection.isNotEmpty()) {
        return dispatchSupplemental("trades", tradeSelection, withinChannelBudget = true)
      }
    }

    val speculativeQuotes = selectEligible("quotes", now, limit = supplementalChunkSize)
    if (speculativeQuotes.isNotEmpty()) {
      return dispatchSupplemental("quotes", speculativeQuotes, withinChannelBudget = false)
    }

    val speculativeTrades = selectEligible("trades", now, limit = supplementalChunkSize)
    if (speculativeTrades.isNotEmpty()) {
      return dispatchSupplemental("trades", speculativeTrades, withinChannelBudget = false)
    }

    return null
  }

  fun beginSupplementalResubscribe(channels: Map<String, List<String>>): Boolean {
    if (!canRequestSupplemental() || pending || channels.isEmpty()) return false
    pending = true
    relayPending = false
    inFlight = PendingRequest.Resubscribe(channels)
    return true
  }

  fun nextRetryDelayMs(): Long? {
    if (!canRequestSupplemental() || pending) return null
    val now = nowMs()
    var soonest: Long? = null
    for (channel in listOf("quotes", "trades")) {
      val remaining = remainingSymbolsFor(channel)
      if (remaining.isEmpty()) continue
      val state = probeByChannel.getValue(channel)
      if (state.splitQueue.isNotEmpty()) return 0L
      if (state.channelBackoffUntilMs > now) {
        val wait = state.channelBackoffUntilMs - now
        soonest = if (soonest == null) wait else minOf(soonest, wait)
        continue
      }
      val eligibleNow = selectEligible(channel, now, limit = 1).isNotEmpty()
      if (eligibleNow) return 0L
      for (symbol in remaining) {
        val until = state.symbolBackoffUntilMs[symbol] ?: continue
        if (until > now) {
          val wait = until - now
          soonest = if (soonest == null) wait else minOf(soonest, wait)
        }
      }
    }
    return soonest
  }

  // Alpaca leaves earlier subscriptions intact on a symbol-limit rejection.
  fun rejectedAddition(code: Int?): Boolean {
    if (!pending || code != 405) return false
    val rejected = inFlight
    pending = false
    relayPending = false
    inFlight = null
    when (rejected) {
      null, PendingRequest.Relay -> {
        relayRejected = true
      }
      is PendingRequest.Resubscribe -> {
        // Keep admitted supplemental coverage intact; SupplementalWsFreshnessTracker bounds retries.
      }
      is PendingRequest.Supplemental -> {
        handleSupplementalRejection(rejected)
      }
    }
    return true
  }

  fun forPrimary(ack: AlpacaSubscription): AlpacaSubscription {
    val completedRequest = inFlight
    pending = false
    relayPending = false
    inFlight = null
    primaryAckReceived = true

    val previousQuotes = lastAckQuotes
    val previousTrades = lastAckTrades
    lastAckTrades = ack.trades.normalizeSymbols()
    lastAckQuotes = ack.quotes.normalizeSymbols()
    lastAckStatuses = ack.statuses.normalizeSymbols()
    lastAckUnique =
      lastAckTrades +
      lastAckQuotes +
      ack.bars1m.normalizeSymbols() +
      ack.updatedBars.normalizeSymbols() +
      lastAckStatuses +
      ack.dailyBars.normalizeSymbols() +
      ack.orderbooks.normalizeSymbols()

    if (
      includeRelay &&
      lastAckTrades.containsAll(IexRelay.symbols) &&
      lastAckQuotes.containsAll(IexRelay.symbols) &&
      lastAckStatuses.containsAll(IexRelay.symbols)
    ) {
      relayComplete = true
    }

    recordAdmittedProgress("quotes", lastAckQuotes - previousQuotes, completedRequest)
    recordAdmittedProgress("trades", lastAckTrades - previousTrades, completedRequest)

    admittedSupplemental =
      mapOf(
        "trades" to ((lastAckTrades intersect universe) - plan["trades"].orEmpty()),
        "quotes" to ((lastAckQuotes intersect universe) - plan["quotes"].orEmpty()),
      ).filterValues { it.isNotEmpty() }

    return ack.copy(
      trades = ack.trades.filter { it.trim().uppercase() in plan["trades"].orEmpty() },
      quotes = ack.quotes.filter { it.trim().uppercase() in plan["quotes"].orEmpty() },
      statuses = ack.statuses.filter { it.trim().uppercase() in plan["statuses"].orEmpty() },
    )
  }

  fun admittedSupplementalByChannel(): Map<String, Set<String>> = admittedSupplemental

  fun forPrimary(element: JsonElement): Boolean {
    val event = element as? JsonObject ?: return false
    val channel =
      when ((event["T"] as? JsonPrimitive)?.content) {
        "t" -> "trades"
        "q" -> "quotes"
        "s" -> "statuses"
        "b" -> "bars"
        "u" -> "updatedBars"
        "l", "c", "x" -> return false
        else -> return true
      }
    val symbol = (event["S"] as? JsonPrimitive)?.content?.trim()?.uppercase()
    return symbol in plan[channel].orEmpty()
  }

  fun forSupplemental(element: JsonElement): Boolean {
    val event = element as? JsonObject ?: return false
    val channel =
      when ((event["T"] as? JsonPrimitive)?.content) {
        "t" -> "trades"
        "q" -> "quotes"
        else -> return false
      }
    val symbol = (event["S"] as? JsonPrimitive)?.content?.trim()?.uppercase()
    return symbol in admittedSupplemental[channel].orEmpty()
  }

  fun isPrimaryMessage(message: AlpacaMessage): Boolean {
    val (channel, symbol) =
      when (message) {
        is AlpacaTrade -> "trades" to message.symbol
        is AlpacaQuote -> "quotes" to message.symbol
        is AlpacaBar -> "bars" to message.symbol
        is AlpacaUpdatedBar -> "updatedBars" to message.symbol
        else -> return true
      }
    return symbol.trim().uppercase() in plan[channel].orEmpty()
  }

  private fun canRequestSupplemental(): Boolean = primaryAckReceived && relayComplete && !relayRejected

  private fun dispatchSupplemental(
    channel: String,
    symbols: List<String>,
    withinChannelBudget: Boolean,
  ): Map<String, List<String>> {
    pending = true
    relayPending = false
    inFlight = PendingRequest.Supplemental(channel, symbols, withinChannelBudget)
    return mapOf(channel to symbols)
  }

  private fun nextSplitChunk(
    channel: String,
    now: Long,
  ): Pair<List<String>, Boolean>? {
    val state = probeByChannel.getValue(channel)
    if (now < state.channelBackoffUntilMs) return null
    val acked = acknowledgedFor(channel)
    while (state.splitQueue.isNotEmpty()) {
      val (chunk, withinBudget) = state.splitQueue.removeFirst()
      val eligible =
        chunk.filter { symbol ->
          symbol !in acked &&
            (state.symbolBackoffUntilMs[symbol] ?: 0L) <= now
        }
      val bounded = fitUniqueBudget(eligible)
      if (bounded.isNotEmpty()) return bounded to withinBudget
    }
    return null
  }

  private fun handleSupplementalRejection(rejected: PendingRequest.Supplemental) {
    val now = nowMs()
    val state = probeByChannel.getValue(rejected.channel)
    if (rejected.symbols.size > 1) {
      val mid = rejected.symbols.size / 2
      val left = rejected.symbols.subList(0, mid)
      val right = rejected.symbols.subList(mid, rejected.symbols.size)
      if (right.isNotEmpty()) state.splitQueue.addFirst(right to rejected.withinChannelBudget)
      if (left.isNotEmpty()) state.splitQueue.addFirst(left to rejected.withinChannelBudget)
      return
    }

    val symbol = rejected.symbols.single()
    val symbolCount = (state.symbolRejectionCount[symbol] ?: 0) + 1
    state.symbolRejectionCount[symbol] = symbolCount
    state.symbolBackoffUntilMs[symbol] = now + backoffDelayMs(symbolCount - 1)
    state.consecutiveSingleRejections += 1

    val probeAtCap =
      state.consecutiveSingleRejections >= 2 ||
        (state.admittedInCurrentProbe == 0 && !rejected.withinChannelBudget)
    if (probeAtCap) {
      state.splitQueue.clear()
      state.channelBackoffUntilMs = now + backoffDelayMs(state.channelBackoffExponent)
      state.channelBackoffExponent = (state.channelBackoffExponent + 1).coerceAtMost(10)
      state.consecutiveSingleRejections = 0
      state.admittedInCurrentProbe = 0
    }
  }

  private fun recordAdmittedProgress(
    channel: String,
    newlyAdmitted: Set<String>,
    completedRequest: PendingRequest?,
  ) {
    if (newlyAdmitted.isEmpty()) return
    val state = probeByChannel.getValue(channel)
    for (symbol in newlyAdmitted) {
      state.symbolBackoffUntilMs.remove(symbol)
      state.symbolRejectionCount.remove(symbol)
    }
    if (completedRequest is PendingRequest.Supplemental && completedRequest.channel == channel) {
      state.consecutiveSingleRejections = 0
      state.channelBackoffExponent = 0
      state.channelBackoffUntilMs = 0L
      state.admittedInCurrentProbe =
        if (completedRequest.withinChannelBudget) 0 else state.admittedInCurrentProbe + newlyAdmitted.size
    }
  }

  private fun selectEligible(
    channel: String,
    now: Long,
    limit: Int,
  ): List<String> {
    if (limit <= 0) return emptyList()
    val state = probeByChannel.getValue(channel)
    if (now < state.channelBackoffUntilMs) return emptyList()
    val candidates =
      remainingSymbolsFor(channel).filter { symbol ->
        (state.symbolBackoffUntilMs[symbol] ?: 0L) <= now
      }
    if (candidates.isEmpty()) return emptyList()
    return fitUniqueBudget(candidates).take(limit)
  }

  private fun remainingSymbolsFor(channel: String): List<String> {
    if (!includeRelay && channel !in plan) return emptyList()
    val remaining = universe - acknowledgedFor(channel)
    if (remaining.isEmpty()) return emptyList()
    return when (channel) {
      "quotes" -> {
        val prioritized = priorityQuotes.filter { it in remaining }
        prioritized + (remaining - prioritized.toSet()).sorted()
      }
      "trades" -> {
        val primaryQuoted = ((plan["quotes"].orEmpty() intersect remaining)).sorted()
        primaryQuoted + (remaining - primaryQuoted.toSet()).sorted()
      }
      else -> remaining.sorted()
    }
  }

  private fun fitUniqueBudget(symbols: List<String>): List<String> {
    val unique = lastAckUnique.toMutableSet()
    val fitted = ArrayList<String>(symbols.size)
    for (symbol in symbols) {
      if (symbol in unique) {
        fitted.add(symbol)
      } else if (unique.size < 30) {
        unique.add(symbol)
        fitted.add(symbol)
      }
    }
    return fitted
  }

  private fun acknowledgedFor(channel: String): Set<String> =
    when (channel) {
      "quotes" -> lastAckQuotes
      "trades" -> lastAckTrades
      else -> emptySet()
    }

  private fun backoffDelayMs(exponent: Int): Long {
    val shift = exponent.coerceIn(0, 10)
    return minOf(rejectionBackoffMaxMs, rejectionBackoffBaseMs * (1L shl shift))
  }

  private fun Collection<String>.normalizeSymbols(): Set<String> =
    map { it.trim().uppercase() }
      .filter { it.isNotEmpty() }
      .toSet()
}

/**
 * Isolated freshness tracker for supplemental IEX WebSocket deliveries.
 * Tracks exchange event timestamps only and never feeds primary pod readiness gates.
 */
internal class SupplementalWsFreshnessTracker(
  private val staleAfterMs: Long = DEFAULT_SUPPLEMENTAL_WS_STALE_MS,
  private val resubscribeCooldownBaseMs: Long = DEFAULT_SUPPLEMENTAL_WS_RESUBSCRIBE_COOLDOWN_MS,
  private val resubscribeCooldownMaxMs: Long = DEFAULT_SUPPLEMENTAL_WS_RESUBSCRIBE_MAX_COOLDOWN_MS,
  private val maxResubscribeAttempts: Int = DEFAULT_SUPPLEMENTAL_WS_MAX_RESUBSCRIBE_ATTEMPTS,
) {
  init {
    require(staleAfterMs > 0L) { "staleAfterMs must be > 0" }
    require(resubscribeCooldownBaseMs > 0L) { "resubscribeCooldownBaseMs must be > 0" }
    require(resubscribeCooldownMaxMs >= resubscribeCooldownBaseMs) {
      "resubscribeCooldownMaxMs must be >= resubscribeCooldownBaseMs"
    }
    require(maxResubscribeAttempts >= 0) { "maxResubscribeAttempts must be >= 0" }
  }

  private data class ResubscribeState(
    val attempts: Int,
    val nextAllowedAtMs: Long,
  )

  private val admittedByChannel = AtomicReference<Map<String, Set<String>>>(emptyMap())
  private val deliveredEventAtMs = AtomicReference(ConcurrentHashMap<Pair<String, String>, Long>())
  private val admittedAtMsByChannel = ConcurrentHashMap<String, Long>()
  private val resubscribeStateByChannel = ConcurrentHashMap<String, ResubscribeState>()

  fun updateAdmitted(
    admitted: Map<String, Set<String>>,
    nowMs: Long,
  ) {
    val cleaned = admitted.filterValues { it.isNotEmpty() }
    val previous = admittedByChannel.getAndSet(cleaned)
    for ((channel, symbols) in cleaned) {
      if (previous[channel].orEmpty() != symbols) {
        admittedAtMsByChannel.putIfAbsent(channel, nowMs)
      }
    }
    admittedAtMsByChannel.keys.retainAll(cleaned.keys)
    resubscribeStateByChannel.keys.retainAll(cleaned.keys)
  }

  fun currentDeliveryMap(): ConcurrentHashMap<Pair<String, String>, Long> = deliveredEventAtMs.get()

  fun recordDelivered(
    deliveryMap: ConcurrentHashMap<Pair<String, String>, Long>,
    channel: String,
    symbol: String,
    eventAtMs: Long,
    nowMs: Long,
  ) {
    val canonicalChannel = canonicalMarketDataChannel(channel) ?: return
    val normalizedSymbol = symbol.trim().uppercase().takeIf { it.isNotEmpty() } ?: return
    deliveryMap.merge(canonicalChannel to normalizedSymbol, eventAtMs) { current, incoming ->
      maxOf(current, incoming)
    }
    if (deliveryMap === deliveredEventAtMs.get() && nowMs >= eventAtMs && nowMs - eventAtMs <= staleAfterMs) {
      resubscribeStateByChannel.remove(canonicalChannel)
    }
  }

  fun liveWebsocketEventAtMsByChannel(): Map<String, Map<String, Long>> {
    val admitted = admittedByChannel.get()
    if (admitted.isEmpty()) return emptyMap()
    val delivered = deliveredEventAtMs.get()
    return admitted.mapValues { (channel, symbols) ->
      buildMap {
        for (symbol in symbols) {
          delivered[channel to symbol]?.let { put(symbol, it) }
        }
      }
    }
  }

  fun staleResubscribeRequest(
    now: Instant,
    marketHolidays: Set<LocalDate>,
  ): Map<String, List<String>>? {
    if (maxResubscribeAttempts <= 0) return null
    if (!isRegularMarketSession(now, marketHolidays) ||
      !isRegularMarketSession(now.minusMillis(staleAfterMs), marketHolidays)
    ) {
      return null
    }
    val admitted = admittedByChannel.get()
    if (admitted.isEmpty()) return null
    val delivered = deliveredEventAtMs.get()
    val nowEpochMs = now.toEpochMilli()
    val staleChannels = LinkedHashMap<String, List<String>>()
    for ((channel, symbols) in admitted) {
      if (symbols.isEmpty()) continue
      val admittedAtMs = admittedAtMsByChannel[channel] ?: continue
      if (nowEpochMs - admittedAtMs < staleAfterMs) continue
      val latestEventAtMs = symbols.mapNotNull { delivered[channel to it] }.maxOrNull()
      val isStale = latestEventAtMs == null || nowEpochMs - latestEventAtMs >= staleAfterMs
      if (!isStale) continue
      val prior = resubscribeStateByChannel[channel]
      if (prior != null && (prior.attempts >= maxResubscribeAttempts || nowEpochMs < prior.nextAllowedAtMs)) {
        continue
      }
      val attemptIndex = prior?.attempts ?: 0
      val cooldownMs =
        minOf(
          resubscribeCooldownMaxMs,
          resubscribeCooldownBaseMs * (1L shl attemptIndex.coerceAtMost(10)),
        )
      resubscribeStateByChannel[channel] =
        ResubscribeState(
          attempts = attemptIndex + 1,
          nextAllowedAtMs = nowEpochMs + cooldownMs,
        )
      admittedAtMsByChannel[channel] = nowEpochMs
      staleChannels[channel] = symbols.sorted()
    }
    return staleChannels.takeIf { it.isNotEmpty() }
  }

  fun nextMaintenanceDelayMs(
    now: Instant,
    marketHolidays: Set<LocalDate>,
  ): Long? {
    if (maxResubscribeAttempts <= 0 || !isRegularMarketSession(now, marketHolidays)) return null
    val admitted = admittedByChannel.get()
    if (admitted.isEmpty()) return null
    val delivered = deliveredEventAtMs.get()
    val nowEpochMs = now.toEpochMilli()
    val rthEligibleAtMs =
      if (isRegularMarketSession(now.minusMillis(staleAfterMs), marketHolidays)) {
        0L
      } else {
        now
          .atZone(ZoneId.of("America/New_York"))
          .toLocalDate()
          .atTime(LocalTime.of(9, 30))
          .atZone(ZoneId.of("America/New_York"))
          .toInstant()
          .toEpochMilli() + staleAfterMs
      }
    var soonest: Long? = null
    for ((channel, symbols) in admitted) {
      if (symbols.isEmpty()) continue
      val prior = resubscribeStateByChannel[channel]
      if (prior != null && prior.attempts >= maxResubscribeAttempts) continue
      val admittedAtMs = admittedAtMsByChannel[channel] ?: continue
      val latestEventAtMs = symbols.mapNotNull { delivered[channel to it] }.maxOrNull()
      val referenceMs = maxOf(admittedAtMs, latestEventAtMs ?: admittedAtMs)
      val staleAtMs = referenceMs + staleAfterMs
      val readyAtMs = maxOf(staleAtMs, prior?.nextAllowedAtMs ?: 0L, rthEligibleAtMs)
      val delay = (readyAtMs - nowEpochMs).coerceAtLeast(0L)
      soonest = if (soonest == null) delay else minOf(soonest, delay)
    }
    return soonest
  }

  fun reset() {
    admittedByChannel.set(emptyMap())
    deliveredEventAtMs.set(ConcurrentHashMap())
    admittedAtMsByChannel.clear()
    resubscribeStateByChannel.clear()
  }
}
