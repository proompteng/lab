package ai.proompteng.dorvud.ws

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** One connection, fixed primary universe. Extra events stay out of primary readiness checks. */
internal class IexSharing(
  primary: Map<String, Collection<String>>,
  primaryUniverse: Collection<String> = primary.values.flatten(),
) {
  private val plan =
    primary.mapValues { (_, symbols) ->
      symbols.map { it.trim().uppercase() }.filter { it.isNotEmpty() }.toSet()
    }
  private val universe =
    primaryUniverse.map { it.trim().uppercase() }.filter { it.isNotEmpty() }.toSet()
  private var requested = false
  private var relayComplete = false
  private var priorityTradesRequested = false
  private var universeQuotesRequested = false
  private var universeTradesRequested = false
  private var exhausted = false
  private var lastAckTrades: Set<String> = emptySet()
  private var lastAckQuotes: Set<String> = emptySet()
  private var lastAckStatuses: Set<String> = emptySet()
  private var lastAckUnique: Set<String> = emptySet()
  private var admittedSupplemental: Map<String, Set<String>> = emptyMap()
  var pending = false
    private set
  var relayPending = false
    private set

  fun afterPrimaryAck(): Map<String, List<String>>? {
    if (requested) return null
    requested = true
    val names = IexRelay.symbols
    if ((names + plan.values.flatten()).size > 30) return null
    val quotes = names + plan["quotes"].orEmpty()
    val trades = names + plan["trades"].orEmpty()
    if (quotes.size + trades.size > 30) return null
    pending = true
    relayPending = true
    return listOf("trades", "quotes", "statuses", "lulds")
      .associateWith { (names - plan[it].orEmpty()).toList() }
      .filterValues { it.isNotEmpty() }
  }

  /**
   * Advances supplemental coverage after the Aranzal relay ACK is complete:
   * 1) fill remaining `quotes + trades <= 30` headroom with primary-quoted universe symbols (e.g. QQQ),
   * 2) request remaining universe quote symbols within `unique <= 30` (gracefully absorbed on 405),
   * 3) request remaining universe trade symbols within `unique <= 30` (gracefully absorbed on 405).
   */
  fun nextSupplementalRequest(): Map<String, List<String>>? {
    if (!relayComplete || pending || exhausted) return null
    if (!priorityTradesRequested) {
      priorityTradesRequested = true
      val headroom = 30 - (lastAckQuotes.size + lastAckTrades.size)
      val candidates = ((plan["quotes"].orEmpty() intersect universe) - lastAckTrades).sorted()
      val selected = if (headroom > 0) candidates.take(headroom) else emptyList()
      if (selected.isNotEmpty()) {
        pending = true
        return mapOf("trades" to selected)
      }
    }
    if (!universeQuotesRequested) {
      universeQuotesRequested = true
      val remaining = (universe - lastAckQuotes).sorted()
      if (remaining.isNotEmpty() && (lastAckUnique + remaining).size <= 30) {
        pending = true
        return mapOf("quotes" to remaining)
      }
    }
    if (!universeTradesRequested) {
      universeTradesRequested = true
      val remaining = (universe - lastAckTrades).sorted()
      if (remaining.isNotEmpty() && (lastAckUnique + remaining).size <= 30) {
        pending = true
        return mapOf("trades" to remaining)
      }
    }
    return null
  }

  // Alpaca leaves earlier subscriptions intact on a symbol-limit rejection.
  fun rejectedAddition(code: Int?): Boolean {
    if (!pending || code != 405) return false
    pending = false
    relayPending = false
    exhausted = true
    return true
  }

  fun forPrimary(ack: AlpacaSubscription): AlpacaSubscription {
    pending = false
    relayPending = false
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
      lastAckTrades.containsAll(IexRelay.symbols) &&
      lastAckQuotes.containsAll(IexRelay.symbols) &&
      lastAckStatuses.containsAll(IexRelay.symbols)
    ) {
      relayComplete = true
    }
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

  private fun Collection<String>.normalizeSymbols(): Set<String> =
    map { it.trim().uppercase() }
      .filter { it.isNotEmpty() }
      .toSet()
}
