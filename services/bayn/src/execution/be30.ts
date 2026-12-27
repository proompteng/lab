import { Result, Schema } from 'effect'

import { PositionSide, type Order } from '../broker/alpaca/model'
import { buildAtomicStopReplaceRequest } from '../broker/alpaca/replace-order'
import { alpacaOrderTypeToContract } from '../broker/alpaca/wire-adapters'
import { OrderType } from './contracts'
import { canonicalHashV1Result } from '../hash'
import { isJevProtocolV51, isJevProtocolV52OrNewer } from '../jev/protocol-features'
import {
  be30BufferBps,
  be30LimitSlippageBps,
  be30Policy,
  v51ProtectiveStopLimitSlippageBps,
  v52Be20Policy,
} from '../jev/v47-equity-policy'
import { Sha256Schema, StrictNonEmptyStringSchema, UtcInstantSchema, strictParseOptions } from '../schemas'
import { DynamicExitSnapshotSchema, evaluateDynamicExitPolicy, type DynamicExitSnapshot } from './dynamic-exit-policy'

export const be30Config = Object.freeze({
  enabled: true,
  policy: {
    breakevenRatchet: {
      mode: 'entry_breakeven',
      activateFavorableBps: be30Policy.ratchet.triggerBps,
      offsetBps: be30BufferBps,
    },
    trailingStop: { mode: 'disabled' },
  },
  limitSlippageBps: be30LimitSlippageBps,
  maxQuoteAgeMs: be30Policy.maximumEvidenceAgeMs,
} as const)

export const v51Be30Config = Object.freeze({
  ...be30Config,
  limitSlippageBps: v51ProtectiveStopLimitSlippageBps,
} as const)

export const v52Be20Config = Object.freeze({
  ...be30Config,
  policy: {
    ...be30Config.policy,
    breakevenRatchet: {
      ...be30Config.policy.breakevenRatchet,
      activateFavorableBps: v52Be20Policy.ratchet.triggerBps,
    },
  },
  limitSlippageBps: v51ProtectiveStopLimitSlippageBps,
} as const)

export const be30ConfigForProtocol = (protocol: { readonly schemaVersion: string }) =>
  isJevProtocolV52OrNewer(protocol) ? v52Be20Config : isJevProtocolV51(protocol) ? v51Be30Config : be30Config

export const be30CostBuffer = (price: bigint) => (price * BigInt(be30BufferBps) + 9_999n) / 10_000n

const snapshotCodec = Schema.toCodecJson(DynamicExitSnapshotSchema)
const Basis = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-be30.v1'),
  intentId: Sha256Schema,
  entryDecisionHash: Sha256Schema,
  authorityGenerationHash: Sha256Schema,
  cycleId: Sha256Schema,
  accountId: StrictNonEmptyStringSchema,
  reconciliationId: Sha256Schema,
  excursionContentHash: Sha256Schema,
  validUntil: UtcInstantSchema,
  parentBrokerOrderId: StrictNonEmptyStringSchema,
  profitBrokerOrderId: StrictNonEmptyStringSchema,
  profitClientOrderId: StrictNonEmptyStringSchema,
  limitSlippageBps: Schema.optionalKey(Schema.Literals([be30LimitSlippageBps, v51ProtectiveStopLimitSlippageBps])),
  triggerBps: Schema.optionalKey(Schema.Literals([be30Policy.ratchet.triggerBps, v52Be20Policy.ratchet.triggerBps])),
  snapshot: Schema.toEncoded(snapshotCodec),
})

export const Be30CommandSchema = Schema.Struct({
  ...Basis.fields,
  requestHash: Sha256Schema,
  replacementClientOrderId: StrictNonEmptyStringSchema,
  stopPriceMicros: Schema.String,
  stopLimitPriceMicros: Schema.String,
})
export type Be30Command = typeof Be30CommandSchema.Type

const planBe30 = (
  snapshot: DynamicExitSnapshot,
  limitSlippageBps: number = be30LimitSlippageBps,
  triggerBps: number = be30Policy.ratchet.triggerBps,
) =>
  Result.gen(function* () {
    const { protection, entry, symbol, side } = snapshot
    const { identity, takeProfit } = protection
    if (
      identity === undefined ||
      takeProfit === undefined ||
      snapshot.feeSlippageBufferMicros !== be30CostBuffer(entry.priceMicros) ||
      protection.initialStopPriceMicros !== protection.stopPriceMicros
    )
      return yield* Result.fail('Invalid BE30 basis')
    const exitPolicy = triggerBps === v52Be20Policy.ratchet.triggerBps ? v52Be20Policy : be30Policy
    const decision = yield* evaluateDynamicExitPolicy(exitPolicy, snapshot)
    if (decision.kind !== 'RATCHET') return null
    // Bind the protocol's sealed protective stop-limit collar (5 bps through v50, 20 bps in v51/v52).
    const replaceInput = {
      ...identity,
      symbol,
      side: side === 'LONG' ? PositionSide.Long : PositionSide.Short,
      currentStopPriceMicros: protection.stopPriceMicros,
      stopPriceMicros: decision.stopPriceMicros,
      takeProfitLimitPriceMicros: takeProfit.priceMicros,
      limitSlippageBps,
    }
    const request = yield* buildAtomicStopReplaceRequest(replaceInput)
    return {
      _tag: 'Replace' as const,
      request,
      replaceInput,
      currentStopPriceMicros: protection.stopPriceMicros,
      targetStopPriceMicros: decision.stopPriceMicros,
    }
  })

export const makeBe30Command = (
  basis: Omit<typeof Basis.Type, 'snapshot' | 'schemaVersion' | 'limitSlippageBps' | 'triggerBps'>,
  snapshot: DynamicExitSnapshot,
  limitSlippageBps: typeof be30LimitSlippageBps | typeof v51ProtectiveStopLimitSlippageBps = be30LimitSlippageBps,
  triggerBps: typeof be30Policy.ratchet.triggerBps | typeof v52Be20Policy.ratchet.triggerBps = be30Policy.ratchet
    .triggerBps,
) =>
  Result.gen(function* () {
    const plan = yield* planBe30(snapshot, limitSlippageBps, triggerBps)
    if (plan === null) return null
    const { request } = plan
    return yield* Schema.decodeUnknownResult(
      Be30CommandSchema,
      strictParseOptions,
    )({
      ...basis,
      schemaVersion: 'bayn.jev-be30.v1',
      ...(limitSlippageBps === be30LimitSlippageBps ? {} : { limitSlippageBps }),
      ...(triggerBps === be30Policy.ratchet.triggerBps ? {} : { triggerBps }),
      snapshot: yield* Schema.encodeResult(snapshotCodec)(snapshot),
      requestHash: request.requestHash,
      replacementClientOrderId: request.clientOrderId,
      stopPriceMicros: request.stopPriceMicros.toString(),
      stopLimitPriceMicros: request.stopLimitPriceMicros.toString(),
    })
  })

export const reproduceBe30Plan = (command: Be30Command) =>
  Result.gen(function* () {
    const snapshot = yield* Schema.decodeUnknownResult(snapshotCodec, strictParseOptions)(command.snapshot)
    const plan = yield* planBe30(
      snapshot,
      command.limitSlippageBps ?? be30LimitSlippageBps,
      command.triggerBps ?? be30Policy.ratchet.triggerBps,
    )
    if (
      plan === null ||
      command.validUntil <= snapshot.asOf ||
      command.requestHash !== plan.request.requestHash ||
      command.replacementClientOrderId !== plan.request.clientOrderId ||
      command.stopPriceMicros !== plan.request.stopPriceMicros.toString() ||
      command.stopLimitPriceMicros !== plan.request.stopLimitPriceMicros.toString()
    )
      return yield* Result.fail('BE30 command does not reproduce')
    return { plan, snapshot }
  })

export const decodeBe30Command = (input: unknown, hash: string) =>
  Result.gen(function* () {
    const command = yield* Schema.decodeUnknownResult(Be30CommandSchema, strictParseOptions)(input)
    if ((yield* canonicalHashV1Result(command)) !== hash) return yield* Result.fail('BE30 command hash mismatch')
    yield* reproduceBe30Plan(command)
    return command
  })

export const be30ProtectionMatches = (
  command: Be30Command,
  snapshot: DynamicExitSnapshot,
  parent: Order,
  stop: Order,
  profit: Order,
) =>
  command.accountId === parent.accountId &&
  command.parentBrokerOrderId === parent.brokerOrderId &&
  snapshot.symbol === parent.symbol &&
  snapshot.entry.filledQuantityAtoms.toString() === parent.quantityAtoms &&
  command.profitBrokerOrderId === profit.brokerOrderId &&
  command.profitClientOrderId === profit.clientOrderId &&
  snapshot.protection.takeProfit?.priceMicros.toString() === profit.limitPriceMicros &&
  snapshot.protection.identity?.brokerOrderId === stop.brokerOrderId &&
  snapshot.protection.identity?.currentClientOrderId === stop.clientOrderId &&
  snapshot.protection.stopPriceMicros.toString() === stop.stopPriceMicros &&
  snapshot.protection.stopLimitPriceMicros.toString() === stop.limitPriceMicros &&
  alpacaOrderTypeToContract(stop.orderType) === OrderType.StopLimit
