import { Result } from 'effect'

import type { Account } from '../../broker/alpaca/model'
import { cryptoTakerFeeBps, effectiveCryptoFeeTier, type CryptoTakerFeeBps } from '../../broker/crypto-fees'
import { InstrumentError, MarketKind, instrumentMarket } from '../../instruments'
import { OrderSide as IntentOrderSide, type Intent } from '../contracts'
import { currentEntryMarketEnabled } from '../trading-scope'

/** Existing long positions may exit through the normal ownership, risk and capital checks. */
export const currentSubmissionMarketAllowed = (intent: Pick<Intent, 'symbol' | 'side'>): boolean =>
  currentEntryMarketEnabled(instrumentMarket(intent.symbol)) || intent.side === IntentOrderSide.Sell

export const validateCryptoEntryFeeCeiling = (
  intent: Intent,
  account: Account,
  maximumTakerFeeBps: CryptoTakerFeeBps | null,
  closeOnly: boolean,
  observedAt: string,
): Result.Result<void, InstrumentError> => {
  if (closeOnly || intent.side !== IntentOrderSide.Buy || instrumentMarket(intent.symbol) !== MarketKind.Crypto)
    return Result.succeed(undefined)
  const currentMaximum = cryptoTakerFeeBps(
    effectiveCryptoFeeTier(account.cryptoFeeTier, account.observedAt, observedAt),
  )
  return maximumTakerFeeBps !== null && currentMaximum <= maximumTakerFeeBps
    ? Result.succeed(undefined)
    : Result.fail(
        new InstrumentError({
          symbol: intent.symbol,
          message:
            'The current broker crypto fee bound exceeds the sealed entry estimate or its binding is unavailable',
        }),
      )
}
