package ai.proompteng.dorvud.ws

import kotlinx.serialization.json.Json
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class IexSharingTest {
  private val bars = "AAPL AMD AMZN AVGO COHR CRDO GOOGL INTC IWM LITE META MRVL MSFT MU NFLX NVDA QQQ SMH SNDK SPY TSLA WDC".split(" ")
  private val quotes = "AAPL AMD AMZN AVGO GOOGL INTC META MSFT NVDA QQQ SPY".split(" ")
  private val trades = "AAPL AMD AMZN AVGO GOOGL INTC META MSFT NVDA QQQ SPY".split(" ")
  private val plan = mapOf("bars" to bars, "trades" to trades, "quotes" to quotes)

  @Test
  fun extraCoverageIsAdditiveAndBounded() {
    val sharing = IexSharing(plan)
    val want = IexRelay.symbols
    assertEquals(14, want.size)
    assertEquals(26, (want + bars).size)
    val additions = requireNotNull(sharing.afterPrimaryAck())
    assertEquals(setOf("trades", "quotes", "statuses", "lulds"), additions.keys)
    assertEquals(15, (want + quotes).size)
    assertEquals(15, (want + trades).size)
    assertEquals(30, (want + quotes).size + (want + trades).size)
    assertNull(IexSharing(plan + ("trades" to trades + "IWM")).afterPrimaryAck())
    assertNull(IexSharing(plan + ("quotes" to quotes + "IWM")).afterPrimaryAck())
    assertTrue(sharing.pending)
    assertEquals(want - quotes, additions.getValue("quotes").toSet())
    assertEquals(want - trades, additions.getValue("trades").toSet())
    assertEquals(want, additions.getValue("statuses").toSet())
    assertEquals(want, additions.getValue("lulds").toSet())
    assertNull(sharing.afterPrimaryAck())
    assertNull(IexSharing(plan + ("bars" to bars + listOf("ONE", "TWO", "THREE", "FOUR", "FIVE"))).afterPrimaryAck())
  }

  @Test
  fun primaryCoverageAndTopicsStayUnchanged() {
    val sharing = IexSharing(plan)
    val want = IexRelay.symbols
    val primary = AlpacaSubscription(trades = trades, quotes = quotes, bars1m = bars)
    assertEquals(primary, sharing.forPrimary(primary))
    sharing.afterPrimaryAck()
    val union =
      primary.copy(
        trades = (trades + want).distinct(),
        quotes = (quotes + want).distinct(),
        statuses = want.toList(),
      )
    assertEquals(primary, sharing.forPrimary(union))
    assertFalse(sharing.rejectedAddition(405))
    assertEquals(emptyList(), sharing.forPrimary(union.copy(trades = listOf("CSCO", "JPM", "BAC", "CVX"))).trades)

    fun accepts(
      tag: String,
      name: String,
    ) = sharing.forPrimary(Json.parseToJsonElement("""{"T":"$tag","S":"$name"}"""))

    for (symbol in bars + want) {
      assertEquals(symbol in bars, accepts("b", symbol))
      assertEquals(symbol in quotes, accepts("q", symbol))
      assertEquals(symbol in trades, accepts("t", symbol))
      for (type in listOf("s", "c", "x", "l")) assertFalse(accepts(type, symbol))
    }
    assertTrue(accepts("error", ""))
  }

  @Test
  fun onlyAPendingSupplementCanBeDeniedLocally() {
    val sharing = IexSharing(plan)
    assertFalse(sharing.rejectedAddition(405))
    sharing.afterPrimaryAck()
    for (code in listOf(400, 401, 406, 407, 409, null)) assertFalse(sharing.rejectedAddition(code))
    assertTrue(sharing.rejectedAddition(405))
    assertFalse(sharing.rejectedAddition(405))
    assertNull(sharing.afterPrimaryAck())
  }
}
