import { Result } from 'effect'

import type { ExecutionCapitalSnapshot } from '../execution/mutation-authority'

export const fixedCapitalPricing =
  (proposedExposureNotional: bigint, proposedOrderNotional: bigint, openOrderNotionals: ReadonlyMap<string, bigint>) =>
  ({ account }: ExecutionCapitalSnapshot) =>
    Result.succeed({
      buyingPowerMicros: account.buyingPowerMicros,
      proposedExposureNotional,
      proposedOrderNotional,
      openOrderNotionals,
    })
