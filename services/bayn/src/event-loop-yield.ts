import { Effect } from 'effect'

/**
 * Cooperatively yield to the Effect / Node.js scheduler between slices of large
 * broker snapshot work so health probes, Restate heartbeats, and timers stay responsive
 * while preserving deterministic TestClock progression.
 */
export const yieldToEventLoop: Effect.Effect<void> = Effect.sleep(0)
