import { instrumentMarket, MarketKind } from '../instruments'
import { quantityScale } from '../quantity'
import { equityShortIsEligible } from '../execution/equity-short'
import { matchesProtectionCloseBook } from '../execution/protection-close-basis'
import { Result, pipe } from 'effect'

import { AccountStatus, OrderStatus, ReconciliationStatus } from '../execution/contracts'
import { desiredQuantityAtoms } from '../strategy/execution-model/fixed-point'
import { canonicalHashV1Result } from '../hash'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { activeReplayEntrySizingScalePpm, scaleReplayEntryQuantityAtoms } from './entry-sizing-control'
import {
  TargetPlanReason,
  canonicalizePlannerInputFailure,
  deriveTargetsFailure,
  type BlockedTargetPlanReason,
  type PlannedTargetQuantity,
  type TargetPlannerFailure,
  type TargetPlannerInput,
} from './model'

const WEIGHT_SUM_TOLERANCE = 1e-12

export const compareText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

const sameStrings = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((value, index) => value === right[index])

const isUnresolved = (status: OrderStatus): boolean =>
  status === OrderStatus.New || status === OrderStatus.PartiallyFilled || status === OrderStatus.Pending

const referencePriceMaterial = (referencePrices: TargetPlannerInput['referencePrices']) => {
  const { contentHash: _contentHash, ...material } = referencePrices
  return material
}

export interface TargetPlannerHashes {
  readonly inputHash: string
  readonly referencePriceHash: string
  readonly reconciledBrokerStateHash: string
}

export interface TargetPlannerFacts {
  readonly input: TargetPlannerInput
  readonly inputHash: string
  readonly referencePriceHash: string
  readonly reconciledBrokerStateHash: string
  readonly targetSymbols: readonly string[]
  readonly priceSymbols: readonly string[]
  readonly prices: ReadonlyMap<string, bigint>
  readonly bidPrices: ReadonlyMap<string, bigint>
  readonly askPrices: ReadonlyMap<string, bigint>
  readonly maximumBuyQuantities: ReadonlyMap<string, bigint>
  readonly maximumSellQuantities: ReadonlyMap<string, bigint>
  readonly positions: ReadonlyMap<string, bigint>
  readonly positionQuantities: readonly bigint[]
  readonly positionMarketValues: readonly bigint[]
  readonly observedAt: number
  readonly submissionCutoffAt: number
  readonly sourceTimes: readonly number[]
  readonly priceIncrement: bigint
  readonly quantityIncrement: bigint
  readonly minimumBuyNotional: bigint
  readonly equity: bigint
  readonly allocationCapital: bigint
  readonly availableBuyingPower: bigint
}

export interface PlannedTargetFact {
  readonly target: PlannedTargetQuantity
  readonly referencePrice: bigint
  readonly delta: bigint
  readonly blockedReason?: TargetPlanReason.InsufficientBuyLiquidity
}

const plannerInputHash = (
  input: TargetPlannerInput,
  operation: 'input' | 'reference-price',
  value: unknown,
): Result.Result<string, TargetPlannerFailure> =>
  pipe(
    canonicalHashV1Result(value),
    Result.mapError((cause) =>
      canonicalizePlannerInputFailure({
        reason: 'hash',
        message: `validated target-planner ${operation} evidence is not canonicalizable`,
        facts: { cycleId: input.cycleId },
        cause,
      }),
    ),
  )

export const deriveTargetPlannerHashes = (
  input: TargetPlannerInput,
): Result.Result<TargetPlannerHashes, TargetPlannerFailure> =>
  Result.all({
    inputHash: plannerInputHash(input, 'input', input),
    referencePriceHash: plannerInputHash(input, 'reference-price', referencePriceMaterial(input.referencePrices)),
    reconciledBrokerStateHash: pipe(
      reconciledStateHash(input.brokerState),
      Result.mapError((cause) =>
        canonicalizePlannerInputFailure({
          reason: 'hash',
          message: 'validated target-planner reconciled broker state is not canonicalizable',
          facts: { cycleId: input.cycleId },
          cause,
        }),
      ),
    ),
  })

export const parseTargetPlannerFacts = (input: TargetPlannerInput, hashes: TargetPlannerHashes): TargetPlannerFacts => {
  const targetSymbols = Object.keys(input.targetWeights).sort(compareText)
  const priceSymbols = Object.keys(input.referencePrices.priceMicros).sort(compareText)
  const prices = new Map(
    Object.entries(input.referencePrices.priceMicros).map(([symbol, price]) => [symbol, BigInt(price)]),
  )
  const bidPrices = new Map(
    Object.entries(input.referencePrices.bidPriceMicros).map(([symbol, price]) => [symbol, BigInt(price)] as const),
  )
  const askPrices = new Map(
    Object.entries(input.referencePrices.askPriceMicros).map(([symbol, price]) => [symbol, BigInt(price)] as const),
  )
  const maximumBuyQuantities = new Map(
    Object.entries(input.executionTerms.maximumBuyQuantityAtoms).map(
      ([symbol, quantity]) => [symbol, BigInt(quantity)] as const,
    ),
  )
  const maximumSellQuantities = new Map(
    Object.entries(input.executionTerms.maximumSellQuantityAtoms).map(
      ([symbol, quantity]) => [symbol, BigInt(quantity)] as const,
    ),
  )
  const positionQuantities = input.brokerState.positions.map((position) => BigInt(position.quantityAtoms))
  const positionMarketValues = input.brokerState.positions.map((position) => BigInt(position.marketValueMicros))
  const positions = new Map(
    input.brokerState.positions.map((position) => [position.symbol, BigInt(position.quantityAtoms)] as const),
  )
  const equity = BigInt(input.brokerState.account.equityMicros)
  const rawSourceTimes: string[] = [
    input.referencePrices.observedAt,
    input.brokerState.account.observedAt,
    input.brokerState.positionsObservedAt,
    input.brokerState.ordersObservedAt,
    input.brokerState.reconciliation.reconciledAt,
  ]
  const seenSourceTimes = new Set<string>(rawSourceTimes)
  for (let index = 0; index < input.brokerState.positions.length; index++) {
    const observedAt = input.brokerState.positions[index]!.observedAt
    if (!seenSourceTimes.has(observedAt)) {
      seenSourceTimes.add(observedAt)
      rawSourceTimes.push(observedAt)
    }
  }
  for (let index = 0; index < input.brokerState.orders.length; index++) {
    const observedAt = input.brokerState.orders[index]!.observedAt
    if (!seenSourceTimes.has(observedAt)) {
      seenSourceTimes.add(observedAt)
      rawSourceTimes.push(observedAt)
    }
  }
  return {
    input,
    ...hashes,
    targetSymbols,
    priceSymbols,
    prices,
    bidPrices,
    askPrices,
    maximumBuyQuantities,
    maximumSellQuantities,
    positions,
    positionQuantities,
    positionMarketValues,
    observedAt: Date.parse(input.observedAt),
    submissionCutoffAt: Date.parse(input.submissionCutoffAt),
    sourceTimes: rawSourceTimes.map(Date.parse),
    priceIncrement: BigInt(input.precision.priceIncrementMicros),
    quantityIncrement: BigInt(input.precision.quantityIncrementAtoms),
    minimumBuyNotional: BigInt(input.precision.minimumBuyNotionalMicros),
    equity,
    allocationCapital: BigInt(input.allocationCapitalMicros),
    availableBuyingPower: BigInt(input.brokerState.account.buyingPowerMicros),
  }
}

const identityAndSessionMatch = (facts: TargetPlannerFacts): boolean => {
  const { input, priceSymbols, targetSymbols } = facts
  const accountId = input.accountId
  const partialScope = input.executionTerms.executionPurpose !== undefined
  return (
    (targetSymbols.length > 0 || input.brokerState.positions.length === 0) &&
    sameStrings(targetSymbols, priceSymbols) &&
    input.referencePrices.signalDate === input.signalDate &&
    input.signalDate <= input.referencePrices.observedAt.slice(0, 10) &&
    input.brokerState.account.accountId === accountId &&
    input.brokerState.reconciliation.accountId === accountId &&
    input.brokerState.positions.every(
      (position) => position.accountId === accountId && (partialScope || targetSymbols.includes(position.symbol)),
    ) &&
    input.brokerState.orders.every((order) => order.accountId === accountId)
  )
}

const brokerStateIsCoherent = (facts: TargetPlannerFacts): boolean => {
  const {
    input,
    positionMarketValues,
    positionQuantities,
    priceIncrement,
    prices,
    bidPrices,
    askPrices,
    quantityIncrement,
  } = facts
  const state = input.brokerState
  let previousPositionSymbol: string | undefined
  for (let index = 0; index < state.positions.length; index++) {
    const position = state.positions[index]!
    if (previousPositionSymbol !== undefined && !(previousPositionSymbol < position.symbol)) return false
    previousPositionSymbol = position.symbol
    if (position.observedAt !== state.positionsObservedAt) return false
    const quantity = positionQuantities[index]
    const marketValue = positionMarketValues[index]
    if (
      quantity === undefined ||
      marketValue === undefined ||
      (quantity === 0n) !== (marketValue === 0n) ||
      (quantity > 0n && marketValue <= 0n) ||
      (quantity < 0n && marketValue >= 0n) ||
      quantity % quantityIncrement !== 0n
    ) {
      return false
    }
  }
  let previousBrokerOrderId: string | undefined
  const seenClientOrderIds = new Set<string>()
  let latestInlineObservation = ''
  let unknownOrderCount = 0
  for (let index = 0; index < state.orders.length; index++) {
    const order = state.orders[index]!
    if (previousBrokerOrderId !== undefined && !(previousBrokerOrderId < order.brokerOrderId)) return false
    previousBrokerOrderId = order.brokerOrderId
    if (seenClientOrderIds.has(order.clientOrderId)) return false
    seenClientOrderIds.add(order.clientOrderId)
    if (order.observedAt > state.ordersObservedAt) return false
    if (order.observedAt > latestInlineObservation) latestInlineObservation = order.observedAt
    if (order.intentId === undefined) unknownOrderCount += 1
  }
  const tailLatestObservedAt = state.settledOrderTail?.latestObservedAt
  if (tailLatestObservedAt !== undefined && tailLatestObservedAt > state.ordersObservedAt) return false
  const latestOrderObservation =
    tailLatestObservedAt !== undefined && tailLatestObservedAt > latestInlineObservation
      ? tailLatestObservedAt
      : latestInlineObservation
  if (
    (state.orders.length > 0 || state.settledOrderTail !== undefined) &&
    latestOrderObservation !== state.ordersObservedAt
  ) {
    return false
  }
  if (state.unknownOrderCount !== unknownOrderCount) return false
  if (facts.allocationCapital > facts.equity) return false
  if (input.referencePrices.contentHash !== facts.referencePriceHash) return false
  let grossWeight = 0
  const maxSymbolWeight = (input.maximumSymbolWeight ?? 1) + WEIGHT_SUM_TOLERANCE
  for (const weight of Object.values(input.targetWeights)) {
    const absWeight = Math.abs(weight)
    if (absWeight > maxSymbolWeight) return false
    grossWeight += absWeight
  }
  if (grossWeight > (input.maximumGrossWeight ?? 1) + WEIGHT_SUM_TOLERANCE) return false
  for (const map of [prices, bidPrices, askPrices]) {
    for (const [symbol, price] of map) {
      if (price % (instrumentMarket(symbol) === MarketKind.Crypto ? 1n : priceIncrement) !== 0n) return false
    }
  }
  return true
}

const brokerStateIsCurrent = (facts: TargetPlannerFacts): boolean => {
  const { input } = facts
  const state = input.brokerState
  const reconciliation = state.reconciliation
  const stateHash = facts.reconciledBrokerStateHash
  return (
    reconciliation.status === ReconciliationStatus.Exact &&
    reconciliation.discrepancies.length === 0 &&
    reconciliation.expectedHash === stateHash &&
    reconciliation.observedHash === stateHash &&
    reconciliation.reconciledAt >= state.account.observedAt &&
    reconciliation.reconciledAt >= state.positionsObservedAt &&
    reconciliation.reconciledAt >= state.ordersObservedAt
  )
}

export const referenceNotional = (quantityAtoms: bigint, priceMicros: bigint): bigint =>
  (quantityAtoms * priceMicros + 1_000_000_000n - 1n) / 1_000_000_000n

export const derivePlannedTargetFacts = (
  facts: TargetPlannerFacts,
): Result.Result<ReadonlyArray<PlannedTargetFact>, TargetPlannerFailure> =>
  [...facts.prices.entries()]
    .sort(([left], [right]) => compareText(left, right))
    .reduce<Result.Result<ReadonlyArray<PlannedTargetFact>, TargetPlannerFailure>>(
      (result, [symbol]) =>
        Result.flatMap(result, (targetFacts) => {
          const currentQuantity = facts.positions.get(symbol) ?? 0n
          const targetWeight = facts.input.targetWeights[symbol]
          if (targetWeight === undefined) {
            return Result.fail(
              deriveTargetsFailure({
                reason: 'precision',
                message: 'reference-price symbol has no corresponding target weight',
                facts: {
                  cycleId: facts.input.cycleId,
                  symbol,
                },
              }),
            )
          }
          const desiredAt = (price: bigint) =>
            Result.mapError(
              desiredQuantityAtoms(
                facts.allocationCapital,
                Math.abs(targetWeight),
                price,
                {
                  precision: {
                    ...facts.input.precision,
                    quantityIncrementAtoms: (instrumentMarket(symbol) === MarketKind.Equity
                      ? quantityScale
                      : facts.quantityIncrement
                    ).toString(),
                  },
                },
                facts.input.maximumSymbolWeight === undefined
                  ? undefined
                  : { maximumWeight: facts.input.maximumSymbolWeight },
              ).pipe(Result.map((quantity) => (targetWeight < 0 ? -quantity : quantity))),
              (cause) =>
                deriveTargetsFailure({
                  reason: 'precision',
                  message: 'target quantity could not be represented at the declared precision',
                  facts: {
                    cycleId: facts.input.cycleId,
                    symbol,
                    targetWeight,
                  },
                  cause,
                }),
            )
          const bidPrice = facts.bidPrices.get(symbol)
          const askPrice = facts.askPrices.get(symbol)
          const selectedTarget = (() => {
            if (bidPrice === undefined || askPrice === undefined) {
              return Result.fail(
                deriveTargetsFailure({
                  reason: 'precision',
                  message: 'quote-bound target has no complete verified bid/ask pair',
                  facts: { cycleId: facts.input.cycleId, symbol },
                }),
              )
            }
            return Result.map(Result.all({ bid: desiredAt(bidPrice), ask: desiredAt(askPrice) }), ({ bid, ask }) => {
              if (currentQuantity < ask) return { referencePrice: askPrice, quantity: ask }
              if (currentQuantity > bid) return { referencePrice: bidPrice, quantity: bid }
              return { referencePrice: askPrice, quantity: currentQuantity }
            })
          })()
          return Result.flatMap(selectedTarget, (selected) => {
            const desiredDelta = selected.quantity - currentQuantity
            const maximumBuyQuantity = facts.maximumBuyQuantities.get(symbol)
            const buyLiquidityUnavailable = desiredDelta > 0n && maximumBuyQuantity === 0n
            const buyLiquidityBlocked =
              buyLiquidityUnavailable &&
              (facts.input.executionTerms.executionPurpose === 'disjoint-entry'
                ? facts.targetSymbols.some((targetSymbol) => (facts.positions.get(targetSymbol) ?? 0n) !== 0n)
                : facts.positionQuantities.some((quantity) => quantity !== 0n))
            if (buyLiquidityUnavailable && !buyLiquidityBlocked) {
              return Result.fail(
                deriveTargetsFailure({
                  reason: 'precision',
                  message: 'quote-bound buy target has no executable displayed ask capacity',
                  facts: {
                    cycleId: facts.input.cycleId,
                    symbol,
                    desiredQuantityAtoms: selected.quantity.toString(),
                    currentQuantityAtoms: currentQuantity.toString(),
                  },
                }),
              )
            }
            const incumbentTargetQuantity = buyLiquidityBlocked
              ? currentQuantity
              : desiredDelta > 0n && maximumBuyQuantity !== undefined && desiredDelta > maximumBuyQuantity
                ? currentQuantity + maximumBuyQuantity
                : selected.quantity < 0n &&
                    desiredDelta < 0n &&
                    (facts.maximumSellQuantities.get(symbol) ?? 0n) > 0n &&
                    -desiredDelta > (facts.maximumSellQuantities.get(symbol) ?? 0n)
                  ? currentQuantity - (facts.maximumSellQuantities.get(symbol) ?? 0n)
                  : selected.quantity
            const incumbentDelta = incumbentTargetQuantity - currentQuantity
            const sellLiquidityExceeded =
              incumbentDelta < 0n && -incumbentDelta > (facts.maximumSellQuantities.get(symbol) ?? 0n)
            const activeScalePpm =
              facts.input.entrySizingControl !== undefined &&
              !buyLiquidityBlocked &&
              !sellLiquidityExceeded &&
              facts.input.executionTerms.executionPurpose === undefined &&
              currentQuantity === 0n &&
              incumbentDelta !== 0n
                ? activeReplayEntrySizingScalePpm(facts.input.entrySizingControl, facts.input.observedAt)
                : undefined
            const freshAnchorSkipped =
              facts.input.freshAnchorControl !== undefined &&
              facts.input.freshAnchorEvaluation?.outcome === 'STALE_ANCHOR_SKIPPED' &&
              facts.input.freshAnchorEvaluation.definingBar.symbol === symbol &&
              !buyLiquidityBlocked &&
              !sellLiquidityExceeded &&
              facts.input.executionTerms.executionPurpose === undefined &&
              currentQuantity === 0n &&
              incumbentDelta !== 0n
            const lotIncrement =
              instrumentMarket(symbol) === MarketKind.Equity ? quantityScale : facts.quantityIncrement
            const targetQuantity = freshAnchorSkipped
              ? currentQuantity
              : activeScalePpm === undefined
                ? incumbentTargetQuantity
                : currentQuantity + scaleReplayEntryQuantityAtoms(incumbentDelta, lotIncrement, activeScalePpm)
            return Result.succeed([
              ...targetFacts,
              {
                referencePrice: selected.referencePrice,
                delta: targetQuantity - currentQuantity,
                ...(buyLiquidityBlocked ? { blockedReason: TargetPlanReason.InsufficientBuyLiquidity } : {}),
                target: {
                  symbol,
                  targetWeight,
                  referencePriceMicros: selected.referencePrice.toString(),
                  currentQuantityAtoms: currentQuantity.toString(),
                  targetQuantityAtoms: targetQuantity.toString(),
                },
              },
            ] as const)
          })
        }),
      Result.succeed([]),
    )

export const selectTargetPlannerPreflightReason = (facts: TargetPlannerFacts): BlockedTargetPlanReason | undefined => {
  const { input } = facts
  if (facts.observedAt >= facts.submissionCutoffAt) return TargetPlanReason.SubmissionCutoffReached
  if (!identityAndSessionMatch(facts)) return TargetPlanReason.IdentityMismatch
  if (!brokerStateIsCoherent(facts)) return TargetPlanReason.InputMismatch
  if (facts.sourceTimes.some((source) => source > facts.observedAt)) return TargetPlanReason.InputMismatch
  if (facts.sourceTimes.some((source) => facts.observedAt - source >= input.maximumInputAgeMs)) {
    return TargetPlanReason.InputStale
  }
  if (!brokerStateIsCurrent(facts)) return TargetPlanReason.ReconciliationNotExact
  if (input.brokerState.account.status !== AccountStatus.Active) return TargetPlanReason.AccountNotActive
  if (input.brokerState.unknownOrderCount > 0) return TargetPlanReason.UnknownOrder
  const forcedClose = input.executionTerms.executionPurpose === 'forced-close'
  const disjointEntry = input.executionTerms.executionPurpose === 'disjoint-entry'
  const targetSymbolSet = new Set(facts.targetSymbols)
  const protectionClose = input.protectionClose
  if (protectionClose !== undefined) {
    if (
      !forcedClose ||
      input.strategyName !== 'jev' ||
      input.executionTerms.priceReference !== 'verified-adverse-quote-boundary' ||
      facts.targetSymbols.length !== 1 ||
      facts.targetSymbols[0] !== protectionClose.symbol ||
      !matchesProtectionCloseBook(
        protectionClose,
        input.brokerState,
        input.cycleId,
        input.observedAt,
        input.maximumInputAgeMs,
      )
    )
      return TargetPlanReason.UnresolvedOrder
  } else if (forcedClose || disjointEntry) {
    if (
      input.brokerState.orders.some(
        (order) => isUnresolved(order.status) && (order.intentId === undefined || targetSymbolSet.has(order.symbol)),
      )
    ) {
      return TargetPlanReason.UnresolvedOrder
    }
  } else if (input.brokerState.orders.some((order) => isUnresolved(order.status))) {
    return TargetPlanReason.UnresolvedOrder
  }
  if (
    Object.entries(input.targetWeights).some(
      ([symbol, weight]) =>
        weight < 0 &&
        (forcedClose ||
          (facts.positions.get(symbol) ?? 0n) !== 0n ||
          instrumentMarket(symbol) !== MarketKind.Equity ||
          !equityShortIsEligible(
            input.executionTerms.equityShortEntries?.[symbol],
            input.accountId,
            symbol,
            input.observedAt,
            Math.min(15_000, input.maximumInputAgeMs),
          )),
    )
  )
    return TargetPlanReason.ShortPositionNotAllowed
  if (
    !forcedClose &&
    (disjointEntry
      ? facts.targetSymbols.some((symbol) => (facts.positions.get(symbol) ?? 0n) < 0n)
      : facts.positionQuantities.some((quantity) => quantity < 0n))
  ) {
    return TargetPlanReason.ShortPositionNotAllowed
  }
  if (facts.equity <= 0n) return TargetPlanReason.NonPositiveEquity
  return undefined
}
