package ai.proompteng.dorvud.ws

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class NotReadyLivenessGateTest {
  @Test
  fun `completed market tunnel retries avoid restart churn but stalled retries still fail liveness`() {
    var now = 1_000L
    val gate = NotReadyLivenessGate(killAfterMs = 120_000) { now }
    val gates = ReadinessGates(alpacaWs = false, kafka = true, tradeUpdates = true, marketDataChannels = false)
    gate.recordReadiness(false)
    repeat(12) {
      now += 30_000
      gate.recordReadiness(false)
      gate.recordMarketDataTunnelRetry(gates)
      assertFalse(gate.shouldFailLiveness())
    }
    now += 119_999
    assertFalse(gate.shouldFailLiveness())
    now += 1
    assertTrue(gate.shouldFailLiveness())
  }

  @Test
  fun `market tunnel retry cannot mask kafka or trade update failures`() {
    for (gates in listOf(ReadinessGates(false, false, true), ReadinessGates(false, true, false))) {
      var now = 1_000L
      val gate = NotReadyLivenessGate(killAfterMs = 120_000) { now }
      gate.recordReadiness(false)
      repeat(4) {
        now += 30_000
        gate.recordMarketDataTunnelRetry(gates)
      }
      assertTrue(gate.shouldFailLiveness())
    }
  }

  @Test
  fun `trade update failures still restart while market channels are starved`() {
    for (tradeError in listOf(ReadinessErrorClass.AlpacaAuth, null)) {
      var now = 1_000L
      val gate = NotReadyLivenessGate(killAfterMs = 120_000) { now }
      repeat(5) {
        val error =
          ReadinessClassifier.readinessErrorClassForGates(
            ready = false,
            gates = ReadinessGates(alpacaWs = true, kafka = true, tradeUpdates = false, marketDataChannels = false),
            alpacaErrorClass = null,
            kafkaErrorClass = null,
            tradeUpdatesErrorClass = tradeError,
            fallbackErrorClass = ReadinessErrorClass.MarketDataChannelStarvation,
            marketDataChannelErrorClass = ReadinessErrorClass.MarketDataChannelStarvation,
          )
        assertEquals(tradeError ?: ReadinessErrorClass.Unknown, error)
        gate.recordReadiness(ready = false, livenessFailureEligible = requireNotNull(error).shouldEscalateToLivenessFailure())
        now += 30_000
      }
      assertTrue(gate.shouldFailLiveness())
    }
  }

  @Test
  fun `channel starvation keeps readiness false without restarting an authenticated forwarder`() {
    var now = 1_000L
    val gate = NotReadyLivenessGate(killAfterMs = 120_000) { now }
    val error =
      ReadinessClassifier.readinessErrorClassForGates(
        ready = false,
        gates = ReadinessGates(alpacaWs = true, kafka = true, tradeUpdates = true, marketDataChannels = false),
        alpacaErrorClass = null,
        kafkaErrorClass = null,
        tradeUpdatesErrorClass = null,
        fallbackErrorClass = ReadinessErrorClass.MarketDataChannelStarvation,
      )
    assertEquals(ReadinessErrorClass.MarketDataChannelStarvation, error)
    gate.recordReadiness(ready = false, livenessFailureEligible = requireNotNull(error).shouldEscalateToLivenessFailure())
    now += 300_000
    assertFalse(gate.shouldFailLiveness())

    gate.recordReadiness(ready = false, livenessFailureEligible = ReadinessErrorClass.KafkaProduce.shouldEscalateToLivenessFailure())
    now += 120_000
    assertTrue(gate.shouldFailLiveness())
  }

  @Test
  fun `liveness stays healthy while readiness has not failed`() {
    var now = 1_000L
    val gate = NotReadyLivenessGate(killAfterMs = 5_000) { now }

    assertFalse(gate.shouldFailLiveness())
    now += 60_000
    assertFalse(gate.shouldFailLiveness())
  }

  @Test
  fun `liveness fails after readiness remains not-ready beyond threshold`() {
    var now = 1_000L
    val gate = NotReadyLivenessGate(killAfterMs = 5_000) { now }

    gate.recordReadiness(false)
    now += 4_999
    assertFalse(gate.shouldFailLiveness())
    now += 1
    assertTrue(gate.shouldFailLiveness())
  }

  @Test
  fun `ready transition clears not-ready timer`() {
    var now = 1_000L
    val gate = NotReadyLivenessGate(killAfterMs = 5_000) { now }

    gate.recordReadiness(false)
    now += 3_000
    gate.recordReadiness(true)
    now += 10_000
    assertFalse(gate.shouldFailLiveness())

    gate.recordReadiness(false)
    now += 5_000
    assertTrue(gate.shouldFailLiveness())
  }

  @Test
  fun `non-restartable not-ready transition clears liveness timer`() {
    var now = 1_000L
    val gate = NotReadyLivenessGate(killAfterMs = 5_000) { now }

    gate.recordReadiness(false)
    now += 3_000
    gate.recordReadiness(false, livenessFailureEligible = false)
    now += 10_000
    assertFalse(gate.shouldFailLiveness())

    gate.recordReadiness(false)
    now += 5_000
    assertTrue(gate.shouldFailLiveness())
  }
}
