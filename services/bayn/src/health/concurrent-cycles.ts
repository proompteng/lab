import { hasWorkingBracketCoverage } from '../broker/alpaca/protection-group'
import type { ObservedBrokerState } from '../broker/alpaca/observed-snapshot'
import type { CycleOperationsProjection } from '../cycle/observability'
import type { CycleReadProjection } from '../cycle/store/observability'

export const verifyConcurrentCycles = (
  { concurrentHoldings, ...cycle }: CycleReadProjection,
  broker: ObservedBrokerState | undefined,
): CycleOperationsProjection => {
  if (
    broker === undefined ||
    broker.snapshot.account.value.id !== cycle.current?.accountId ||
    concurrentHoldings === undefined ||
    !hasWorkingBracketCoverage(broker, concurrentHoldings)
  )
    return cycle
  return { ...cycle, concurrentCyclesVerified: true }
}
