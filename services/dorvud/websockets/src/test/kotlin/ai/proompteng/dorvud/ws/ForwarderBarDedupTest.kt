package ai.proompteng.dorvud.ws

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals

class ForwarderBarDedupTest {
  @Test
  fun `updated bar correction does not collide with regular bar`() {
    val regular =
      AlpacaBar(
        symbol = "AAPL",
        open = 100.0,
        high = 101.0,
        low = 99.0,
        close = 100.5,
        volume = 10.0,
        timestamp = "2026-07-18T20:00:00Z",
      )
    val updated =
      AlpacaUpdatedBar(
        symbol = "AAPL",
        open = 100.0,
        high = 101.5,
        low = 99.0,
        close = 101.0,
        volume = 12.0,
        timestamp = "2026-07-18T20:00:00Z",
      )

    assertNotEquals(barDedupKey(regular), barDedupKey(updated))
    assertNotEquals(barDedupKey(regular, "iex"), barDedupKey(regular, "overnight"))
    assertEquals(barDedupKey(regular, "iex"), barDedupKey(regular.copy(), "iex"))
  }

  @Test
  fun `duplicate updates retain the same dedup key and distinct values do not collide`() {
    val first =
      AlpacaUpdatedBar(
        symbol = "AAPL",
        open = 100.0,
        high = 101.5,
        low = 99.0,
        close = 101.0,
        volume = 12.0,
        timestamp = "2026-07-18T20:00:00Z",
      )
    val identical = first.copy()
    val changed = first.copy(close = 101.25)

    assertEquals(barDedupKey(first), barDedupKey(identical))
    assertNotEquals(barDedupKey(first), barDedupKey(changed))

    val regular =
      AlpacaBar(
        symbol = "AAPL",
        open = 100.0,
        high = 101.5,
        low = 99.0,
        close = 101.0,
        volume = 12.0,
        timestamp = "2026-07-18T20:00:00Z",
      )
    assertNotEquals(barDedupKey(regular), barDedupKey(regular.copy(volume = 13.0)))
  }

  @Test
  fun `equity quote dedup keys distinguish distinct top-of-book updates sharing a timestamp`() {
    val wide =
      AlpacaQuote(
        symbol = "AAPL",
        bidPrice = 100.0,
        bidSize = 100.0,
        askPrice = 101.0,
        askSize = 100.0,
        timestamp = "2026-12-29T15:00:00.123456789Z",
      )
    val tight = wide.copy(bidPrice = 100.48, askPrice = 100.50)
    val withdrawn = wide.copy(bidPrice = 0.0, bidSize = 0.0)
    val duplicate = wide.copy()

    assertNotEquals(quoteDedupKey(wide, "iex"), quoteDedupKey(tight, "iex"))
    assertNotEquals(quoteDedupKey(wide, "iex"), quoteDedupKey(withdrawn, "iex"))
    assertNotEquals(quoteDedupKey(wide, "iex"), quoteDedupKey(wide, "delayed_sip"))
    assertEquals(quoteDedupKey(wide, "iex"), quoteDedupKey(duplicate, "iex"))
  }
}
