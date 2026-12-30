package ai.proompteng.dorvud.ws

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** One connection, fixed primary universe. Extra events must never enter its Kafka topics or freshness checks. */
internal class IexSharing(
  primary: Map<String, Collection<String>>,
) {
  private val plan = primary.mapValues { it.value.toSet() }
  private var requested = false
  var pending = false
    private set

  fun afterPrimaryAck(): Map<String, List<String>>? {
    if (requested) return null
    requested = true
    val names = IexRelay.symbols
    val shared = iexSubscriptionBudgetUsage(plan, names)
    if (shared.distinctSymbolCount > BASIC_SYMBOL_CHANNEL_LIMIT ||
      shared.countedChannelSubscriptions > BASIC_SYMBOL_CHANNEL_LIMIT
    ) {
      return null
    }
    pending = true
    return listOf("trades", "quotes", "statuses", "lulds")
      .associateWith { (names - plan[it].orEmpty()).toList() }
      .filterValues { it.isNotEmpty() }
  }

  // Alpaca leaves earlier subscriptions intact on a symbol-limit rejection.
  fun rejectedAddition(code: Int?): Boolean {
    if (!pending || code != 405) return false
    pending = false
    return true
  }

  fun forPrimary(ack: AlpacaSubscription): AlpacaSubscription {
    pending = false
    return ack.copy(
      trades = ack.trades.filter { it in plan["trades"].orEmpty() },
      quotes = ack.quotes.filter { it in plan["quotes"].orEmpty() },
      statuses = ack.statuses.filter { it in plan["statuses"].orEmpty() },
    )
  }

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
    return (event["S"] as? JsonPrimitive)?.content in plan[channel].orEmpty()
  }
}
