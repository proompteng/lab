package ai.proompteng.dorvud.ws

import java.util.concurrent.atomic.AtomicReference

internal enum class BrokerStream {
  TRADE_UPDATES,
  ACTIVITIES,
}

internal class BrokerStreams {
  private sealed interface State {
    data class Connecting(
      val failures: Int,
    ) : State

    data object Ready : State

    data class Backoff(
      val attempt: Int,
    ) : State

    data object Stopped : State
  }

  private val states = AtomicReference<Map<BrokerStream, State>>(BrokerStream.entries.associateWith { State.Connecting(0) })

  fun ready(): Boolean = states.get().values.all { it == State.Ready }

  fun ready(stream: BrokerStream): Boolean = states.get().getValue(stream) == State.Ready

  fun acknowledged(stream: BrokerStream) {
    transition(stream) {
      check(it is State.Connecting)
      State.Ready
    }
  }

  fun disconnected(stream: BrokerStream): Int =
    transition(stream) {
      when (it) {
        is State.Connecting -> State.Backoff((it.failures + 1).coerceAtMost(16))
        State.Ready -> State.Backoff(1)
        else -> error("Disconnected $stream outside a session")
      }
    }.attempt

  fun reconnect(stream: BrokerStream) {
    transition(stream) {
      check(it is State.Backoff)
      State.Connecting(it.attempt)
    }
  }

  fun stop(stream: BrokerStream) {
    transition(stream) { State.Stopped }
  }

  private fun <T : State> transition(
    stream: BrokerStream,
    next: (State) -> T,
  ): T {
    while (true) {
      val previous = states.get()
      val updated = next(previous.getValue(stream))
      if (states.compareAndSet(previous, previous + (stream to updated))) return updated
    }
  }
}
