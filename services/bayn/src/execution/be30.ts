import { Result, Schema } from 'effect'

import { PositionSide, type Order } from '../broker/alpaca/model'
import { buildAtomicStopReplaceRequest } from '../broker/alpaca/replace-order'
import { alpacaOrderTypeToContract } from '../broker/alpaca/wire-adapters'
import { OrderType } from './contracts'
import { canonicalHashV1Result } from '../hash'
import { isJevProtocolV51, isJevProtocolV52OrNewer, isJevProtocolV61 } from '../jev/protocol-features'
import {
  be30BufferBps,
  be30LimitSlippageBps,
  be30Policy,
  v51ProtectiveStopLimitSlippageBps,
  v52Be20Policy,
} from '../jev/v47-equity-policy'
import { Sha256Schema, StrictNonEmptyStringSchema, UtcInstantSchema, strictParseOptions } from '../schemas'
import {
  DynamicExitSnapshotSchema,
  closeTrail50SessionHoldDynamicExitPolicy,
  evaluateDynamicExitPolicy,
  type DynamicExitSnapshot,
} from './dynamic-exit-policy'

const closeTrail50TriggerBps = 50 as const
const closeTrail50TrailBps = 50 as const
if (
  closeTrail50SessionHoldDynamicExitPolicy.ratchet.kind !== 'CLOSE_TRAIL_BPS' ||
  closeTrail50SessionHoldDynamicExitPolicy.ratchet.triggerBps !== closeTrail50TriggerBps ||
  closeTrail50SessionHoldDynamicExitPolicy.ratchet.trailBps !== closeTrail50TrailBps
) {
  throw new Error('closeTrail50SessionHoldDynamicExitPolicy must remain CLOSE_TRAIL_BPS 50/50')
}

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

export const v61CloseTrail50Config = Object.freeze({
  enabled: true,
  maxReplacementsPerIntent: 1 as const,
  policy: {
    breakevenRatchet: { mode: 'disabled' as const },
    trailingStop: {
      mode: 'peak_favorable' as const,
      activateFavorableBps: closeTrail50TriggerBps,
      trailDistanceBps: closeTrail50TrailBps,
    },
  },
  limitSlippageBps: v51ProtectiveStopLimitSlippageBps,
  maxQuoteAgeMs: closeTrail50SessionHoldDynamicExitPolicy.maximumEvidenceAgeMs,
} as const)

export const be30ConfigForProtocol = (protocol: { readonly schemaVersion: string }) =>
  isJevProtocolV61(protocol)
    ? v61CloseTrail50Config
    : isJevProtocolV52OrNewer(protocol)
      ? v52Be20Config
      : isJevProtocolV51(protocol)
        ? v51Be30Config
        : be30Config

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
  triggerBps: Schema.optionalKey(
    Schema.Literals([be30Policy.ratchet.triggerBps, v52Be20Policy.ratchet.triggerBps, closeTrail50TriggerBps]),
  ),
  ratchetKind: Schema.optionalKey(Schema.Literal('CLOSE_TRAIL_BPS')),
  trailBps: Schema.optionalKey(Schema.Literal(closeTrail50TrailBps)),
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
  ratchetKind?: 'CLOSE_TRAIL_BPS',
  trailBps?: typeof closeTrail50TrailBps,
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
    if ((ratchetKind === 'CLOSE_TRAIL_BPS') !== (trailBps !== undefined)) {
      return yield* Result.fail('Invalid BE30 ratchet kind and trailBps pairing')
    }
    if (
      ratchetKind === 'CLOSE_TRAIL_BPS' &&
      (triggerBps !== closeTrail50TriggerBps ||
        trailBps !== closeTrail50TrailBps ||
        limitSlippageBps !== v51ProtectiveStopLimitSlippageBps)
    ) {
      return yield* Result.fail('Invalid CLOSE_TRAIL_BPS command parameters')
    }
    if (ratchetKind === undefined && triggerBps === closeTrail50TriggerBps) {
      return yield* Result.fail('CLOSE_TRAIL_BPS trigger requires ratchetKind and trailBps')
    }
    const exitPolicy =
      ratchetKind === 'CLOSE_TRAIL_BPS'
        ? closeTrail50SessionHoldDynamicExitPolicy
        : triggerBps === v52Be20Policy.ratchet.triggerBps
          ? v52Be20Policy
          : be30Policy
    const decision = yield* evaluateDynamicExitPolicy(exitPolicy, snapshot)
    if (decision.kind !== 'RATCHET') return null
    // Bind the protocol's sealed protective stop-limit collar (5 bps through v50, 20 bps in v51/v52/v61).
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
    if (ratchetKind === 'CLOSE_TRAIL_BPS') {
      const direction = side === 'LONG' ? 1n : -1n
      if (direction * (request.stopLimitPriceMicros - entry.priceMicros) <= snapshot.feeSlippageBufferMicros) {
        return null
      }
    }
    return {
      _tag: 'Replace' as const,
      request,
      replaceInput,
      currentStopPriceMicros: protection.stopPriceMicros,
      targetStopPriceMicros: decision.stopPriceMicros,
    }
  })

export const makeBe30Command = (
  basis: Omit<
    typeof Basis.Type,
    'snapshot' | 'schemaVersion' | 'limitSlippageBps' | 'triggerBps' | 'ratchetKind' | 'trailBps'
  >,
  snapshot: DynamicExitSnapshot,
  limitSlippageBps: typeof be30LimitSlippageBps | typeof v51ProtectiveStopLimitSlippageBps = be30LimitSlippageBps,
  triggerBps:
    | typeof be30Policy.ratchet.triggerBps
    | typeof v52Be20Policy.ratchet.triggerBps
    | typeof closeTrail50TriggerBps = be30Policy.ratchet.triggerBps,
  ratchetKind?: 'CLOSE_TRAIL_BPS',
  trailBps?: typeof closeTrail50TrailBps,
) =>
  Result.gen(function* () {
    const plan = yield* planBe30(snapshot, limitSlippageBps, triggerBps, ratchetKind, trailBps)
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
      ...(ratchetKind === undefined ? {} : { ratchetKind }),
      ...(trailBps === undefined ? {} : { trailBps }),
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
      command.ratchetKind,
      command.trailBps,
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
