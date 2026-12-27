package ai.proompteng.dorvud.ws

import java.util.concurrent.atomic.AtomicLong

internal class NotReadyLivenessGate(
  private val killAfterMs: Long,
  private val nowMs: () -> Long = { System.currentTimeMillis() },
) {
  private val notReadySinceMs = AtomicLong(0)

  fun recordReadiness(
    ready: Boolean,
    livenessFailureEligible: Boolean = true,
  ) {
    if (ready || !livenessFailureEligible) {
      notReadySinceMs.set(0)
      return
    }
    notReadySinceMs.compareAndSet(0, nowMs())
  }

  // Completed upstream retries are progress, but do not exempt a stalled retry loop from liveness.
  fun recordMarketDataTunnelRetry(gates: ReadinessGates) {
    if (!gates.alpacaWs && gates.kafka && gates.tradeUpdates) {
      notReadySinceMs.set(nowMs())
    }
  }

  fun shouldFailLiveness(): Boolean {
    val since = notReadySinceMs.get()
    if (since <= 0) return false
    return nowMs() - since >= killAfterMs
  }
}
