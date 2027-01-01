package ai.proompteng.dorvud.ws

import kotlinx.serialization.json.Json
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class IexSharingTest {
  private val bars = "AAPL AMD AMZN AVGO COHR CRDO GOOGL INTC IWM LITE META MRVL MSFT MU NFLX NVDA QQQ SMH SNDK SPY TSLA WDC".split(" ")
  private val quotes = "AAPL AMZN GOOGL META MSFT NVDA QQQ".split(" ")
  private val trades = listOf("NVDA")
  private val plan = mapOf("bars" to bars, "trades" to trades, "quotes" to quotes)

  @Test
  fun extraCoverageIsAdditiveAndBounded() {
    val sharing = IexSharing(plan)
    val want = IexRelay.symbols
    assertEquals(14, want.size)
    assertEquals(26, (want + bars).size)
    val additions = requireNotNull(sharing.afterPrimaryAck())
    assertEquals(setOf("trades", "quotes", "statuses", "lulds"), additions.keys)
    assertEquals(29, (want + quotes).size + (want + trades).size)
    assertNull(IexSharing(plan + ("trades" to trades + listOf("IWM", "QQQ"))).afterPrimaryAck())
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
    assertEquals(emptyList(), sharing.forPrimary(union.copy(trades = listOf("SPY"))).trades)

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

  @Test
  fun stagedSupplementalRequestsExpandBaynTradesWithoutLeakingRelaySymbols() {
    val sharing = IexSharing(plan, bars)
    val want = IexRelay.symbols
    val primary = AlpacaSubscription(trades = trades, quotes = quotes, bars1m = bars)
    assertEquals(primary, sharing.forPrimary(primary))
    assertTrue(sharing.admittedSupplementalByChannel().isEmpty())
    assertNull(sharing.nextSupplementalRequest())

    // Stage 1: exact Aranzal relay supplement.
    val stage1 = requireNotNull(sharing.afterPrimaryAck())
    assertTrue(sharing.relayPending)
    assertEquals(want - quotes, stage1.getValue("quotes").toSet())
    assertEquals(want - trades, stage1.getValue("trades").toSet())
    val stage1Ack =
      primary.copy(
        trades = (trades + want).distinct(),
        quotes = (quotes + want).distinct(),
        statuses = want.toList(),
      )
    assertEquals(primary, sharing.forPrimary(stage1Ack))
    assertFalse(sharing.relayPending)
    val admittedAfterStage1 = sharing.admittedSupplementalByChannel()
    assertEquals((want intersect bars.toSet()) - trades.toSet(), admittedAfterStage1.getValue("trades"))
    assertEquals((want intersect bars.toSet()) - quotes.toSet(), admittedAfterStage1.getValue("quotes"))
    for (relayOnly in listOf("CSCO", "JPM", "BAC", "CVX")) {
      assertFalse(relayOnly in admittedAfterStage1.getValue("trades"))
      assertFalse(relayOnly in admittedAfterStage1.getValue("quotes"))
      assertFalse(sharing.forSupplemental(Json.parseToJsonElement("""{"T":"t","S":"$relayOnly"}""")))
      assertFalse(sharing.forSupplemental(Json.parseToJsonElement("""{"T":"q","S":"$relayOnly"}""")))
    }
    assertTrue(sharing.forSupplemental(Json.parseToJsonElement("""{"T":"t","S":"INTC"}""")))
    assertFalse(sharing.forPrimary(Json.parseToJsonElement("""{"T":"t","S":"INTC"}""")))
    assertFalse(sharing.isPrimaryMessage(AlpacaTrade(symbol = "INTC", price = 20.0, size = 100.0, timestamp = "2026-12-30T15:00:00Z")))
    assertTrue(sharing.isPrimaryMessage(AlpacaTrade(symbol = "NVDA", price = 140.0, size = 100.0, timestamp = "2026-12-30T15:00:00Z")))
    assertFalse(sharing.forSupplemental(Json.parseToJsonElement("""{"T":"s","S":"INTC"}""")))
    assertFalse(sharing.forSupplemental(Json.parseToJsonElement("""{"T":"l","S":"INTC"}""")))
    assertFalse(sharing.forSupplemental(Json.parseToJsonElement("""{"T":"c","S":"INTC"}""")))
    assertFalse(sharing.forSupplemental(Json.parseToJsonElement("""{"T":"x","S":"INTC"}""")))

    // Stage 2: QQQ fills the remaining quotes + trades <= 30 headroom (15 + 15 = 30).
    val stage2 = requireNotNull(sharing.nextSupplementalRequest())
    assertFalse(sharing.relayPending)
    assertEquals(mapOf("trades" to listOf("QQQ")), stage2)
    val stage2Ack = stage1Ack.copy(trades = (stage1Ack.trades + "QQQ").distinct())
    assertEquals(primary, sharing.forPrimary(stage2Ack))
    assertTrue("QQQ" in sharing.admittedSupplementalByChannel().getValue("trades"))
    assertTrue(sharing.forSupplemental(Json.parseToJsonElement("""{"T":"t","S":"QQQ"}""")))
    assertFalse(sharing.forPrimary(Json.parseToJsonElement("""{"T":"t","S":"QQQ"}""")))

    // Stage 3: remaining 11 Bayn quote symbols fit within unique <= 30 and take priority over trades.
    val stage3 = requireNotNull(sharing.nextSupplementalRequest())
    val remainingQuotes = (bars.toSet() - stage2Ack.quotes.toSet()).sorted()
    assertEquals(11, remainingQuotes.size)
    assertTrue("TSLA" in remainingQuotes && "COHR" in remainingQuotes)
    assertEquals(mapOf("quotes" to remainingQuotes), stage3)
    val stage3Ack = stage2Ack.copy(quotes = (stage2Ack.quotes + remainingQuotes).distinct())
    assertEquals(primary, sharing.forPrimary(stage3Ack))
    assertEquals(bars.toSet() - quotes.toSet(), sharing.admittedSupplementalByChannel().getValue("quotes"))
    assertTrue(sharing.forSupplemental(Json.parseToJsonElement("""{"T":"q","S":"TSLA"}""")))
    assertTrue(sharing.forSupplemental(Json.parseToJsonElement("""{"T":"q","S":"COHR"}""")))
    assertFalse(sharing.forPrimary(Json.parseToJsonElement("""{"T":"q","S":"TSLA"}""")))
    assertFalse(sharing.forSupplemental(Json.parseToJsonElement("""{"T":"q","S":"CSCO"}""")))

    // Stage 4: remaining 11 Bayn trade symbols fit within unique <= 30.
    val stage4 = requireNotNull(sharing.nextSupplementalRequest())
    val remainingTrades = (bars.toSet() - stage3Ack.trades.toSet()).sorted()
    assertEquals(11, remainingTrades.size)
    assertEquals(mapOf("trades" to remainingTrades), stage4)
    val stage4Ack = stage3Ack.copy(trades = (stage3Ack.trades + remainingTrades).distinct())
    assertEquals(primary, sharing.forPrimary(stage4Ack))
    assertEquals(bars.toSet() - quotes.toSet(), sharing.admittedSupplementalByChannel().getValue("quotes"))
    assertEquals(bars.toSet() - trades.toSet(), sharing.admittedSupplementalByChannel().getValue("trades"))
    assertNull(sharing.nextSupplementalRequest())
  }

  @Test
  fun stageThreeRejectionPreservesEarlierSupplementalSubscriptions() {
    val sharing = IexSharing(plan, bars)
    val want = IexRelay.symbols
    val primary = AlpacaSubscription(trades = trades, quotes = quotes, bars1m = bars)
    sharing.forPrimary(primary)
    sharing.afterPrimaryAck()
    val stage1Ack =
      primary.copy(
        trades = (trades + want).distinct(),
        quotes = (quotes + want).distinct(),
        statuses = want.toList(),
      )
    sharing.forPrimary(stage1Ack)
    assertEquals(mapOf("trades" to listOf("QQQ")), sharing.nextSupplementalRequest())
    val stage2Ack = stage1Ack.copy(trades = (stage1Ack.trades + "QQQ").distinct())
    sharing.forPrimary(stage2Ack)
    val stage3 = requireNotNull(sharing.nextSupplementalRequest())
    assertEquals(11, stage3.getValue("quotes").size)
    assertTrue(sharing.rejectedAddition(405))
    assertNull(sharing.nextSupplementalRequest())
    val admitted = sharing.admittedSupplementalByChannel()
    assertEquals(((want intersect bars.toSet()) + "QQQ") - trades.toSet(), admitted.getValue("trades"))
    assertEquals((want intersect bars.toSet()) - quotes.toSet(), admitted.getValue("quotes"))
    assertFalse("TSLA" in admitted.getValue("quotes"))
    assertFalse("IWM" in admitted.getValue("trades"))
  }

  @Test
  fun stageFourTradesRejectionPreservesAdmittedSupplementalQuotes() {
    val sharing = IexSharing(plan, bars)
    val want = IexRelay.symbols
    val primary = AlpacaSubscription(trades = trades, quotes = quotes, bars1m = bars)
    sharing.forPrimary(primary)
    sharing.afterPrimaryAck()
    val stage1Ack =
      primary.copy(
        trades = (trades + want).distinct(),
        quotes = (quotes + want).distinct(),
        statuses = want.toList(),
      )
    sharing.forPrimary(stage1Ack)
    assertEquals(mapOf("trades" to listOf("QQQ")), sharing.nextSupplementalRequest())
    val stage2Ack = stage1Ack.copy(trades = (stage1Ack.trades + "QQQ").distinct())
    sharing.forPrimary(stage2Ack)
    val stage3 = requireNotNull(sharing.nextSupplementalRequest())
    val stage3Ack = stage2Ack.copy(quotes = (stage2Ack.quotes + stage3.getValue("quotes")).distinct())
    sharing.forPrimary(stage3Ack)
    val stage4 = requireNotNull(sharing.nextSupplementalRequest())
    assertEquals(11, stage4.getValue("trades").size)
    assertTrue(sharing.rejectedAddition(405))
    assertNull(sharing.nextSupplementalRequest())
    val admitted = sharing.admittedSupplementalByChannel()
    assertEquals(bars.toSet() - quotes.toSet(), admitted.getValue("quotes"))
    assertTrue("TSLA" in admitted.getValue("quotes"))
    assertTrue("COHR" in admitted.getValue("quotes"))
    assertEquals(((want intersect bars.toSet()) + "QQQ") - trades.toSet(), admitted.getValue("trades"))
    assertFalse("IWM" in admitted.getValue("trades"))
  }

  @Test
  fun supplementalQuotesRespectThirtyUniqueSymbolBudget() {
    val extraUniverse = bars + listOf("EXTRA1", "EXTRA2", "EXTRA3", "EXTRA4", "EXTRA5")
    val sharing = IexSharing(plan, extraUniverse)
    val want = IexRelay.symbols
    val primary = AlpacaSubscription(trades = trades, quotes = quotes, bars1m = bars)
    sharing.forPrimary(primary)
    sharing.afterPrimaryAck()
    val stage1Ack =
      primary.copy(
        trades = (trades + want).distinct(),
        quotes = (quotes + want).distinct(),
        statuses = want.toList(),
      )
    sharing.forPrimary(stage1Ack)
    assertEquals(mapOf("trades" to listOf("QQQ")), sharing.nextSupplementalRequest())
    val stage2Ack = stage1Ack.copy(trades = (stage1Ack.trades + "QQQ").distinct())
    sharing.forPrimary(stage2Ack)
    // 26 already unique + 5 extra universe symbols = 31 > 30, so neither quotes nor trades may exceed the budget.
    assertNull(sharing.nextSupplementalRequest())
  }
}
