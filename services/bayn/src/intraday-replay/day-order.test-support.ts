import { Effect, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { AssetClass, AssetExchange, AssetStatus } from '../broker/alpaca/model'
import { normalizeAssetResult } from '../broker/alpaca/normalizers'
import { IntentState, OrderSide, OrderType, TimeInForce, type Intent } from '../execution/contracts'
import { canonicalHashV1Result } from '../hash'
import type { IntradayQuote } from '../market-data/intraday/model'
import { observedQuoteAt, type ObservedMarketValue } from '../market-data/streaming/projection'
import { streamingFixture } from '../testing/streaming-market-fixture'
import { utcInstantFromEpochMillis } from '../time'
import type { ReplayBrokerConfig } from './broker'

const at = '2026-09-04T14:31:00.000Z'
export const start = Date.parse(at)
const runId = 'a'.repeat(64)
const { protocol, snapshot } = streamingFixture()
const original = snapshot.quotes.find((quote) => quote.symbol === 'AAPL')
if (original === undefined) throw new Error('Missing AAPL fixture quote')
export const quote = (
  delay: number,
  price: number,
  size: number,
  offset: string,
): ObservedMarketValue<IntradayQuote> => {
  const value: IntradayQuote = {
    ...original,
    eventAt: utcInstantFromEpochMillis(start + delay),
    ingestedAt: utcInstantFromEpochMillis(start + delay),
    bidPrice: price,
    askPrice: price,
    bidSize: size,
    askSize: size,
    sourceOffset: offset,
  }
  return {
    value,
    availableAtMs: start + delay,
    sequence: Number(offset) + 1,
    recordHash: Result.getOrThrow(canonicalHashV1Result(value)),
  }
}
const asset = Result.getOrThrow(
  normalizeAssetResult(
    {
      id: '12345678-1234-4234-8234-123456789abc',
      symbol: 'AAPL',
      class: AssetClass.UsEquity,
      exchange: AssetExchange.Nasdaq,
      status: AssetStatus.Active,
      tradable: true,
      fractionable: true,
    },
    'AAPL',
    at,
  ),
)

export const dayBrokerConfig = (retained: readonly ObservedMarketValue<IntradayQuote>[]): ReplayBrokerConfig => ({
  runId,
  sourceManifestHash: 'c'.repeat(64),
  protocol,
  openingCashMicros: '10000000000',
  assumptions: {
    latencyMs: 100,
    slippageBps: 0,
    availableLiquidityPpm: 1_000_000,
    feeMultiplierPpm: 1_000_000,
  },
  fractionalTrading: false,
  assets: [asset],
  calendar: [{ date: '2026-09-04', open: '09:30', close: '16:00', session_open: '0930', session_close: '1600' }],
  quoteAt: (symbol, now, source) =>
    Effect.succeed(observedQuoteAt({ quoteHistory: new Map([[symbol, retained]]) }, symbol, now, source)),
  advanceToArrival: (now) => TestClock.setTime(now),
})
export const dayOrder = (accountId: string, quantity: number): Intent => ({
  schemaVersion: 'bayn.execution-intent.v5',
  intentId: '1'.repeat(64),
  riskDecisionId: '6'.repeat(64),
  authorityGenerationHash: '2'.repeat(64),
  cycleId: '3'.repeat(64),
  decisionHash: '4'.repeat(64),
  policyHash: '5'.repeat(64),
  strategyName: 'jev',
  accountId,
  clientOrderId: 'day-property',
  symbol: 'AAPL',
  side: OrderSide.Buy,
  orderType: OrderType.Limit,
  timeInForce: TimeInForce.Day,
  quantityAtoms: String(BigInt(quantity) * 1_000_000_000n),
  notionalLimitMicros: String(quantity * 100_000_000),
  limitPriceMicros: '100000000',
  state: IntentState.IoStarted,
  createdAt: at,
})
