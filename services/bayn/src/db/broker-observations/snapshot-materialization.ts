import { Buffer } from 'node:buffer'
import { promisify, types } from 'node:util'
import { gunzip, gzip } from 'node:zlib'
import { Effect } from 'effect'

const gzipAsync = promisify(gzip)
const gunzipAsync = promisify(gunzip)

import type { FeeActivity, FillActivity, Observed, Order, ReadEvidence } from '../../broker/alpaca/model'
import {
  freezeVerifiedBrokerObservationEffect,
  isValidBrokerHistoryCoreEffect,
  isValidObservedBrokerEnvelopeBase,
  isValidReadEvidence,
  observationUnavailable,
  type ObservedBrokerSnapshot,
} from '../../broker/alpaca/observed-snapshot'
import { yieldToEventLoop } from '../../event-loop-yield'
import { canonicalHashV1Effect, canonicalJsonWithHashV1Effect, sha256Effect } from '../../hash'
import { freezeMaterializationEffect } from '../../immutable-evidence'
import { isSha256, isUtcInstant } from '../../schemas'

export const SNAPSHOT_MATERIALIZATION_V2_SCHEMA_VERSION = 'bayn.broker-snapshot-materialization.v2' as const
export const HISTORY_CORE_SCHEMA_VERSION = 'bayn.broker-history-core.v1' as const
export const SPLIT_HISTORY_MIN_ENTRIES = 64
export const HISTORY_KEY_TTL_MS = 300_000
export const HISTORY_REFRESH_INTERVAL_MS = 60_000

const HISTORY_WIRE_PREFIX = 'gz1:'
const MAXIMUM_UNCOMPRESSED_HISTORY_BYTES = 64 * 1024 * 1024
const REHYDRATE_CHUNK_SIZE = 256

export type OrderCoreLeaf = Omit<Order, 'observedAt' | 'legs'>
export type OrderCore = OrderCoreLeaf & { readonly legs?: readonly OrderCoreLeaf[] }

export interface BrokerHistoryCore {
  readonly schemaVersion: typeof HISTORY_CORE_SCHEMA_VERSION
  readonly orders: readonly OrderCore[]
  readonly fills: readonly FillActivity[]
  readonly fees: readonly FeeActivity[]
}

export type EvidenceRun = readonly [evidenceIndex: number, count: number]
export type OrderObservedAtOverride = readonly [
  orderIndex: number,
  observedAt: string,
  legObservedAts?: readonly string[],
]

export interface BrokerSnapshotEnvelopeV2 {
  readonly schemaVersion: typeof SNAPSHOT_MATERIALIZATION_V2_SCHEMA_VERSION
  readonly snapshot: {
    readonly account: ObservedBrokerSnapshot['snapshot']['account']
    readonly positions: ObservedBrokerSnapshot['snapshot']['positions']
    readonly history: {
      readonly coreHash: string
      readonly ordersObservedAt: string
      readonly orderEvidences: readonly ReadEvidence[]
      readonly orderEvidenceRuns: readonly EvidenceRun[]
      readonly orderObservedAtOverrides?: readonly OrderObservedAtOverride[]
      readonly fillEvidences: readonly ReadEvidence[]
      readonly fillEvidenceRuns: readonly EvidenceRun[]
      readonly feeEvidences: readonly ReadEvidence[]
      readonly feeEvidenceRuns: readonly EvidenceRun[]
    }
  }
  readonly configuration: ObservedBrokerSnapshot['configuration']
  readonly openOrders: ObservedBrokerSnapshot['openOrders']
  readonly recentOrders: ObservedBrokerSnapshot['recentOrders']
  readonly recentFills: ObservedBrokerSnapshot['recentFills']
  readonly pendingCashFeeCount: number
  readonly startedAt: string
  readonly completedAt: string
  readonly observedAt: string
}

export interface RetainedBrokerHistoryCore {
  readonly hash: string
  readonly version: symbol
  readonly wireBytes: number
  readonly core: BrokerHistoryCore
  lastOrders?: {
    readonly evidences: readonly ReadEvidence[]
    readonly runs: readonly EvidenceRun[]
    readonly overrides: readonly OrderObservedAtOverride[] | undefined
    readonly rows: readonly Observed<Order>[]
  }
  lastFills?: {
    readonly evidences: readonly ReadEvidence[]
    readonly runs: readonly EvidenceRun[]
    readonly rows: readonly Observed<FillActivity>[]
  }
  lastFees?: {
    readonly evidences: readonly ReadEvidence[]
    readonly runs: readonly EvidenceRun[]
    readonly rows: readonly Observed<FeeActivity>[]
  }
}

export const shouldSplitBrokerSnapshot = (value: ObservedBrokerSnapshot): boolean =>
  value.snapshot.history.orders.rows.length +
    value.snapshot.history.fills.length +
    value.snapshot.history.fees.length >=
  SPLIT_HISTORY_MIN_ENTRIES

const evidenceEquals = (left: ReadEvidence, right: ReadEvidence): boolean => {
  if (left === right) return true
  if (
    left.requestId !== right.requestId ||
    left.status !== right.status ||
    left.contentHash !== right.contentHash ||
    left.observedAt !== right.observedAt
  ) {
    return false
  }
  const leftRate = left.rateLimit
  const rightRate = right.rateLimit
  if (leftRate === rightRate) return true
  if (leftRate === undefined || rightRate === undefined) return false
  return (
    leftRate.limit === rightRate.limit &&
    leftRate.remaining === rightRate.remaining &&
    leftRate.reset === rightRate.reset &&
    leftRate.retryAfter === rightRate.retryAfter
  )
}

const evidenceListsEqual = (left: readonly ReadEvidence[], right: readonly ReadEvidence[]): boolean => {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) {
    if (!evidenceEquals(left[index]!, right[index]!)) return false
  }
  return true
}

const evidenceRunsEqual = (left: readonly EvidenceRun[], right: readonly EvidenceRun[]): boolean => {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) {
    if (left[index]![0] !== right[index]![0] || left[index]![1] !== right[index]![1]) return false
  }
  return true
}

const orderOverrideEquals = (left: OrderObservedAtOverride, right: OrderObservedAtOverride): boolean => {
  if (left === right) return true
  if (left[0] !== right[0] || left[1] !== right[1]) return false
  const leftLegs = left[2]
  const rightLegs = right[2]
  if (leftLegs === rightLegs) return true
  if (leftLegs === undefined || rightLegs === undefined || leftLegs.length !== rightLegs.length) return false
  for (let index = 0; index < leftLegs.length; index++) {
    if (leftLegs[index] !== rightLegs[index]) return false
  }
  return true
}

const orderOverridesEqual = (
  left: readonly OrderObservedAtOverride[] | undefined,
  right: readonly OrderObservedAtOverride[] | undefined,
): boolean => {
  if (left === right) return true
  const leftLen = left?.length ?? 0
  const rightLen = right?.length ?? 0
  if (leftLen !== rightLen) return false
  if (left === undefined || right === undefined) return true
  for (let index = 0; index < leftLen; index++) {
    if (!orderOverrideEquals(left[index]!, right[index]!)) return false
  }
  return true
}

const compressEvidenceRuns = <T>(
  rows: readonly Observed<T>[],
): { readonly evidences: readonly ReadEvidence[]; readonly runs: readonly EvidenceRun[] } => {
  const evidences: ReadEvidence[] = []
  const runs: [number, number][] = []
  let prevIndex = -1
  let prevEvidence: ReadEvidence | undefined
  for (let index = 0; index < rows.length; index++) {
    const evidence = rows[index]!.evidence
    let evidenceIndex: number
    if (prevEvidence !== undefined && evidenceEquals(evidence, prevEvidence)) {
      evidenceIndex = prevIndex
    } else {
      evidenceIndex = -1
      for (let existing = 0; existing < evidences.length; existing++) {
        if (evidenceEquals(evidence, evidences[existing]!)) {
          evidenceIndex = existing
          break
        }
      }
      if (evidenceIndex === -1) {
        evidenceIndex = evidences.length
        evidences.push(evidence)
      }
      prevIndex = evidenceIndex
      prevEvidence = evidence
    }
    const lastRun = runs[runs.length - 1]
    if (lastRun !== undefined && lastRun[0] === evidenceIndex) {
      lastRun[1] += 1
    } else {
      runs.push([evidenceIndex, 1])
    }
  }
  return { evidences, runs }
}

const stripOrderObservedAt = (order: Order): OrderCore => {
  const { observedAt: _observedAt, legs, ...rest } = order
  if (legs === undefined) return rest
  const coreLegs: OrderCoreLeaf[] = Array.from({ length: legs.length })
  for (let index = 0; index < legs.length; index++) {
    const { observedAt: _legObservedAt, legs: _nested, ...legRest } = legs[index]!
    coreLegs[index] = legRest
  }
  return { ...rest, legs: coreLegs }
}

const orderLeafMatchesCore = (order: Order, core: OrderCoreLeaf): boolean =>
  order.accountId === core.accountId &&
  order.brokerOrderId === core.brokerOrderId &&
  order.parentBrokerOrderId === core.parentBrokerOrderId &&
  order.clientOrderId === core.clientOrderId &&
  order.createdAt === core.createdAt &&
  order.updatedAt === core.updatedAt &&
  order.submittedAt === core.submittedAt &&
  order.filledAt === core.filledAt &&
  order.expiredAt === core.expiredAt &&
  order.canceledAt === core.canceledAt &&
  order.failedAt === core.failedAt &&
  order.replacedAt === core.replacedAt &&
  order.replacedBy === core.replacedBy &&
  order.replaces === core.replaces &&
  order.assetId === core.assetId &&
  order.symbol === core.symbol &&
  order.assetClass === core.assetClass &&
  order.quantityAtoms === core.quantityAtoms &&
  order.notionalMicros === core.notionalMicros &&
  order.filledQuantityAtoms === core.filledQuantityAtoms &&
  order.filledAveragePriceMicros === core.filledAveragePriceMicros &&
  order.orderClass === core.orderClass &&
  order.orderType === core.orderType &&
  order.side === core.side &&
  order.timeInForce === core.timeInForce &&
  order.limitPriceMicros === core.limitPriceMicros &&
  order.stopPriceMicros === core.stopPriceMicros &&
  order.status === core.status &&
  order.extendedHours === core.extendedHours &&
  order.trailPercentMicros === core.trailPercentMicros &&
  order.trailPriceMicros === core.trailPriceMicros &&
  order.highWaterMarkMicros === core.highWaterMarkMicros

const orderMatchesCore = (order: Order, core: OrderCore): boolean => {
  if (!orderLeafMatchesCore(order, core)) return false
  const orderLegs = order.legs
  const coreLegs = core.legs
  if (orderLegs === undefined || coreLegs === undefined) return orderLegs === coreLegs
  if (orderLegs.length !== coreLegs.length) return false
  for (let index = 0; index < orderLegs.length; index++) {
    if (!orderLeafMatchesCore(orderLegs[index]!, coreLegs[index]!)) return false
  }
  return true
}

const fillMatches = (left: FillActivity, right: FillActivity): boolean =>
  left === right ||
  (left.accountId === right.accountId &&
    left.activityId === right.activityId &&
    left.cumulativeQuantityAtoms === right.cumulativeQuantityAtoms &&
    left.leavesQuantityAtoms === right.leavesQuantityAtoms &&
    left.priceAtoms === right.priceAtoms &&
    left.quantityAtoms === right.quantityAtoms &&
    left.side === right.side &&
    left.symbol === right.symbol &&
    left.transactionTime === right.transactionTime &&
    left.brokerOrderId === right.brokerOrderId &&
    left.type === right.type &&
    left.orderStatus === right.orderStatus)

const feeMatches = (left: FeeActivity, right: FeeActivity): boolean => {
  if (left === right) return true
  if (
    left.accountId !== right.accountId ||
    left.activityId !== right.activityId ||
    left.date !== right.date ||
    left.netAmountMicros !== right.netAmountMicros ||
    left.cryptoCashFee !== right.cryptoCashFee ||
    left.sourceCreatedAt !== right.sourceCreatedAt
  ) {
    return false
  }
  const leftCoin = left.coinDebit
  const rightCoin = right.coinDebit
  if (leftCoin === rightCoin) return true
  if (leftCoin === undefined || rightCoin === undefined) return false
  return (
    leftCoin.symbol === rightCoin.symbol &&
    leftCoin.quantityAtoms === rightCoin.quantityAtoms &&
    leftCoin.priceAtoms === rightCoin.priceAtoms
  )
}

export const historyMatchesCore = (
  history: ObservedBrokerSnapshot['snapshot']['history'],
  core: BrokerHistoryCore,
): boolean => {
  const orderRows = history.orders.rows
  if (
    orderRows.length !== core.orders.length ||
    history.fills.length !== core.fills.length ||
    history.fees.length !== core.fees.length
  ) {
    return false
  }
  for (let index = 0; index < orderRows.length; index++) {
    if (!orderMatchesCore(orderRows[index]!.value, core.orders[index]!)) return false
  }
  for (let index = 0; index < history.fills.length; index++) {
    if (!fillMatches(history.fills[index]!.value, core.fills[index]!)) return false
  }
  for (let index = 0; index < history.fees.length; index++) {
    if (!feeMatches(history.fees[index]!.value, core.fees[index]!)) return false
  }
  return true
}

export const extractBrokerHistoryCore = (history: ObservedBrokerSnapshot['snapshot']['history']): BrokerHistoryCore => {
  const orderRows = history.orders.rows
  const orders: OrderCore[] = Array.from({ length: orderRows.length })
  for (let index = 0; index < orderRows.length; index++) {
    orders[index] = stripOrderObservedAt(orderRows[index]!.value)
  }
  // Retain the exact values hashed on this poll, independent of mutable broker inputs.
  const fills: FillActivity[] = Array.from({ length: history.fills.length })
  for (let index = 0; index < history.fills.length; index++) {
    fills[index] = { ...history.fills[index]!.value }
  }
  const fees: FeeActivity[] = Array.from({ length: history.fees.length })
  for (let index = 0; index < history.fees.length; index++) {
    const fee = history.fees[index]!.value
    fees[index] = fee.coinDebit === undefined ? { ...fee } : { ...fee, coinDebit: { ...fee.coinDebit } }
  }
  return {
    schemaVersion: HISTORY_CORE_SCHEMA_VERSION,
    orders,
    fills,
    fees,
  }
}

export const buildBrokerSnapshotEnvelopeV2 = (
  value: ObservedBrokerSnapshot,
  coreHash: string,
): BrokerSnapshotEnvelopeV2 => {
  const orderRows = value.snapshot.history.orders.rows
  const { evidences: orderEvidences, runs: orderEvidenceRuns } = compressEvidenceRuns(orderRows)
  const orderObservedAtOverrides: OrderObservedAtOverride[] = []
  for (let index = 0; index < orderRows.length; index++) {
    const row = orderRows[index]!
    const evObservedAt = row.evidence.observedAt
    const legs = row.value.legs
    const legMismatch = legs !== undefined && legs.some((leg) => leg.observedAt !== evObservedAt)
    if (row.value.observedAt !== evObservedAt || legMismatch) {
      if (legMismatch && legs !== undefined) {
        orderObservedAtOverrides.push([index, row.value.observedAt, legs.map((leg) => leg.observedAt)])
      } else {
        orderObservedAtOverrides.push([index, row.value.observedAt])
      }
    }
  }
  const { evidences: fillEvidences, runs: fillEvidenceRuns } = compressEvidenceRuns(value.snapshot.history.fills)
  const { evidences: feeEvidences, runs: feeEvidenceRuns } = compressEvidenceRuns(value.snapshot.history.fees)
  return {
    schemaVersion: SNAPSHOT_MATERIALIZATION_V2_SCHEMA_VERSION,
    snapshot: {
      account: value.snapshot.account,
      positions: value.snapshot.positions,
      history: {
        coreHash,
        ordersObservedAt: value.snapshot.history.orders.observedAt,
        orderEvidences,
        orderEvidenceRuns,
        ...(orderObservedAtOverrides.length > 0 ? { orderObservedAtOverrides } : {}),
        fillEvidences,
        fillEvidenceRuns,
        feeEvidences,
        feeEvidenceRuns,
      },
    },
    configuration: value.configuration,
    openOrders: value.openOrders,
    recentOrders: value.recentOrders,
    recentFills: value.recentFills,
    pendingCashFeeCount: value.pendingCashFeeCount,
    startedAt: value.startedAt,
    completedAt: value.completedAt,
    observedAt: value.observedAt,
  }
}

export const encodeHistoryCoreWire = (core: BrokerHistoryCore) =>
  Effect.gen(function* () {
    const { body: canonicalJson, hash, byteLength: canonicalBytes } = yield* canonicalJsonWithHashV1Effect(core)
    if (canonicalBytes > MAXIMUM_UNCOMPRESSED_HISTORY_BYTES) {
      return yield* observationUnavailable('Broker history exceeds the decompression limit')
    }
    const compressed = yield* Effect.tryPromise({
      try: () => gzipAsync(Buffer.from(canonicalJson, 'utf8'), { level: 1 }),
      catch: (cause) => observationUnavailable('Broker history payload failed compression', cause),
    })
    const wire = `${HISTORY_WIRE_PREFIX}${compressed.toString('base64')}`
    return {
      hash,
      wire,
      canonicalBytes,
      wireBytes: Buffer.byteLength(wire),
    }
  })

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || types.isProxy(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

const isValidEvidenceList = (value: unknown): value is readonly ReadEvidence[] => {
  if (!Array.isArray(value) || types.isProxy(value)) return false
  for (let index = 0; index < value.length; index++) {
    if (!Object.hasOwn(value, index) || !isValidReadEvidence(value[index])) return false
  }
  return true
}

const isValidEvidenceRuns = (value: unknown, evidenceCount: number): value is readonly EvidenceRun[] => {
  if (!Array.isArray(value) || types.isProxy(value)) return false
  for (let index = 0; index < value.length; index++) {
    if (!Object.hasOwn(value, index)) return false
    const run = value[index]
    if (!Array.isArray(run) || types.isProxy(run) || run.length !== 2) return false
    const evIdx: unknown = run[0]
    const count: unknown = run[1]
    if (
      typeof evIdx !== 'number' ||
      !Number.isSafeInteger(evIdx) ||
      evIdx < 0 ||
      evIdx >= evidenceCount ||
      typeof count !== 'number' ||
      !Number.isSafeInteger(count) ||
      count <= 0
    ) {
      return false
    }
  }
  return true
}

const sumEvidenceRuns = (runs: readonly EvidenceRun[]): number => {
  let total = 0
  for (let index = 0; index < runs.length; index++) total += runs[index]![1]
  return total
}

const isValidOrderObservedAtOverrides = (
  value: unknown,
  orderCount: number,
): value is readonly OrderObservedAtOverride[] => {
  if (!Array.isArray(value) || types.isProxy(value)) return false
  let prevOrderIndex = -1
  for (let index = 0; index < value.length; index++) {
    if (!Object.hasOwn(value, index)) return false
    const entry = value[index]
    if (!Array.isArray(entry) || types.isProxy(entry) || (entry.length !== 2 && entry.length !== 3)) return false
    const orderIndex: unknown = entry[0]
    const observedAt: unknown = entry[1]
    if (
      typeof orderIndex !== 'number' ||
      !Number.isSafeInteger(orderIndex) ||
      orderIndex <= prevOrderIndex ||
      orderIndex >= orderCount ||
      typeof observedAt !== 'string' ||
      !isUtcInstant(observedAt)
    ) {
      return false
    }
    if (entry.length === 3) {
      const legObservedAts: unknown = entry[2]
      if (!Array.isArray(legObservedAts) || types.isProxy(legObservedAts) || legObservedAts.length > 2) return false
      for (let legIdx = 0; legIdx < legObservedAts.length; legIdx++) {
        if (typeof legObservedAts[legIdx] !== 'string' || !isUtcInstant(legObservedAts[legIdx])) return false
      }
    }
    prevOrderIndex = orderIndex
  }
  return true
}

export const isBrokerSnapshotEnvelopeV2Candidate = (value: unknown): boolean =>
  isPlainObject(value) && value['schemaVersion'] === SNAPSHOT_MATERIALIZATION_V2_SCHEMA_VERSION

export const isValidBrokerSnapshotEnvelopeV2 = (value: unknown): value is BrokerSnapshotEnvelopeV2 => {
  if (!isPlainObject(value) || Object.keys(value).length !== 10) return false
  if (value['schemaVersion'] !== SNAPSHOT_MATERIALIZATION_V2_SCHEMA_VERSION) return false
  const snapshot = value['snapshot']
  if (!isPlainObject(snapshot) || Object.keys(snapshot).length !== 3) return false
  if (!isValidObservedBrokerEnvelopeBase(value, snapshot['account'], snapshot['positions'])) return false
  const history = snapshot['history']
  if (!isPlainObject(history)) return false
  const hasOverrides = Object.hasOwn(history, 'orderObservedAtOverrides')
  if (Object.keys(history).length !== (hasOverrides ? 9 : 8)) return false
  if (
    typeof history['coreHash'] !== 'string' ||
    !isSha256(history['coreHash']) ||
    typeof history['ordersObservedAt'] !== 'string' ||
    !isUtcInstant(history['ordersObservedAt'])
  ) {
    return false
  }
  const orderEvidences = history['orderEvidences']
  const fillEvidences = history['fillEvidences']
  const feeEvidences = history['feeEvidences']
  if (
    !isValidEvidenceList(orderEvidences) ||
    !isValidEvidenceList(fillEvidences) ||
    !isValidEvidenceList(feeEvidences)
  ) {
    return false
  }
  const orderEvidenceRuns = history['orderEvidenceRuns']
  const fillEvidenceRuns = history['fillEvidenceRuns']
  const feeEvidenceRuns = history['feeEvidenceRuns']
  if (
    !isValidEvidenceRuns(orderEvidenceRuns, orderEvidences.length) ||
    !isValidEvidenceRuns(fillEvidenceRuns, fillEvidences.length) ||
    !isValidEvidenceRuns(feeEvidenceRuns, feeEvidences.length)
  ) {
    return false
  }
  if (hasOverrides) {
    const orderCount = sumEvidenceRuns(orderEvidenceRuns)
    if (!isValidOrderObservedAtOverrides(history['orderObservedAtOverrides'], orderCount)) return false
  }
  return true
}

export const decodeHistoryCoreWire = (wire: string, expectedHash: string) =>
  Effect.gen(function* () {
    if (!wire.startsWith(HISTORY_WIRE_PREFIX)) {
      return yield* observationUnavailable('Valkey broker history payload has invalid encoding prefix')
    }
    const base64Body = wire.slice(HISTORY_WIRE_PREFIX.length)
    const canonicalJson = yield* Effect.tryPromise({
      try: async () => {
        const compressed = Buffer.from(base64Body, 'base64')
        const decompressed = await gunzipAsync(compressed, { maxOutputLength: MAXIMUM_UNCOMPRESSED_HISTORY_BYTES })
        return decompressed.toString('utf8')
      },
      catch: () => observationUnavailable('Valkey broker history payload failed decompression'),
    })
    if (canonicalJson.length >= 65_536) yield* yieldToEventLoop
    const encodedDigest = yield* sha256Effect(canonicalJson)
    const parsed: unknown = yield* Effect.try({
      try: () => JSON.parse(canonicalJson) as unknown,
      catch: () => observationUnavailable('Valkey broker history payload is not valid JSON'),
    })
    if (canonicalJson.length >= 65_536) yield* yieldToEventLoop
    const valid = yield* isValidBrokerHistoryCoreEffect(parsed)
    if (!valid) {
      return yield* observationUnavailable('Valkey broker history payload failed schema validation')
    }
    const core = parsed as BrokerHistoryCore
    if (encodedDigest !== expectedHash) {
      const canonicalHash = yield* canonicalHashV1Effect(core).pipe(
        Effect.mapError(() => observationUnavailable('Valkey broker history payload canonical hash failed')),
      )
      if (canonicalHash !== expectedHash) {
        return yield* observationUnavailable('Valkey broker history payload content hash changed')
      }
    }
    yield* freezeMaterializationEffect(core)
    return core
  })

const buildObservedRows = <T>(
  values: readonly T[],
  evidences: readonly ReadEvidence[],
  runs: readonly EvidenceRun[],
): Effect.Effect<readonly Observed<T>[]> =>
  Effect.gen(function* () {
    const rows: Observed<T>[] = Array.from({ length: values.length })
    let cursor = 0
    for (let runIndex = 0; runIndex < runs.length; runIndex++) {
      const [evIdx, count] = runs[runIndex]!
      const evidence = evidences[evIdx]!
      const runEnd = cursor + count
      while (cursor < runEnd) {
        const chunkEnd = Math.min(runEnd, cursor + REHYDRATE_CHUNK_SIZE)
        for (; cursor < chunkEnd; cursor++) {
          rows[cursor] = { value: values[cursor]!, evidence }
        }
        if (cursor < values.length) yield* yieldToEventLoop
      }
    }
    return rows
  })

export const rehydrateObservedBrokerSnapshot = (
  envelope: BrokerSnapshotEnvelopeV2,
  history: RetainedBrokerHistoryCore,
) =>
  Effect.gen(function* () {
    const h = envelope.snapshot.history
    const core = history.core
    if (
      sumEvidenceRuns(h.orderEvidenceRuns) !== core.orders.length ||
      sumEvidenceRuns(h.fillEvidenceRuns) !== core.fills.length ||
      sumEvidenceRuns(h.feeEvidenceRuns) !== core.fees.length
    ) {
      return yield* observationUnavailable('Valkey broker snapshot envelope history counts disagree with core')
    }

    // Freeze envelope-level evidences first so shared references inside rows skip deep traversal.
    yield* freezeMaterializationEffect(h.orderEvidences)
    yield* freezeMaterializationEffect(h.fillEvidences)
    yield* freezeMaterializationEffect(h.feeEvidences)

    let fills: readonly Observed<FillActivity>[]
    if (
      history.lastFills !== undefined &&
      evidenceListsEqual(history.lastFills.evidences, h.fillEvidences) &&
      evidenceRunsEqual(history.lastFills.runs, h.fillEvidenceRuns)
    ) {
      fills = history.lastFills.rows
    } else {
      fills = yield* buildObservedRows(core.fills, h.fillEvidences, h.fillEvidenceRuns)
      yield* freezeMaterializationEffect(fills)
      history.lastFills = { evidences: h.fillEvidences, runs: h.fillEvidenceRuns, rows: fills }
    }

    let fees: readonly Observed<FeeActivity>[]
    if (
      history.lastFees !== undefined &&
      evidenceListsEqual(history.lastFees.evidences, h.feeEvidences) &&
      evidenceRunsEqual(history.lastFees.runs, h.feeEvidenceRuns)
    ) {
      fees = history.lastFees.rows
    } else {
      fees = yield* buildObservedRows(core.fees, h.feeEvidences, h.feeEvidenceRuns)
      yield* freezeMaterializationEffect(fees)
      history.lastFees = { evidences: h.feeEvidences, runs: h.feeEvidenceRuns, rows: fees }
    }

    let orderRows: readonly Observed<Order>[]
    if (
      history.lastOrders !== undefined &&
      evidenceListsEqual(history.lastOrders.evidences, h.orderEvidences) &&
      evidenceRunsEqual(history.lastOrders.runs, h.orderEvidenceRuns) &&
      orderOverridesEqual(history.lastOrders.overrides, h.orderObservedAtOverrides)
    ) {
      orderRows = history.lastOrders.rows
    } else {
      const prevOrderRows = history.lastOrders?.rows
      const overrides = h.orderObservedAtOverrides
      let overrideCursor = 0
      const builtOrderRows: Observed<Order>[] = Array.from({ length: core.orders.length })
      let orderCursor = 0
      for (let runIndex = 0; runIndex < h.orderEvidenceRuns.length; runIndex++) {
        const [evIdx, count] = h.orderEvidenceRuns[runIndex]!
        const evidence = h.orderEvidences[evIdx]!
        const runEnd = orderCursor + count
        let matchedPrevEvidence: ReadEvidence | undefined
        let mismatchedPrevEvidence: ReadEvidence | undefined
        while (orderCursor < runEnd) {
          const chunkEnd = Math.min(runEnd, orderCursor + REHYDRATE_CHUNK_SIZE)
          for (; orderCursor < chunkEnd; orderCursor++) {
            const orderCore = core.orders[orderCursor]!
            let observedAt = evidence.observedAt
            let legObservedAts: readonly string[] | undefined
            if (
              overrides !== undefined &&
              overrideCursor < overrides.length &&
              overrides[overrideCursor]![0] === orderCursor
            ) {
              observedAt = overrides[overrideCursor]![1]
              legObservedAts = overrides[overrideCursor]![2]
              overrideCursor += 1
            }
            const coreLegs = orderCore.legs
            if (coreLegs === undefined) {
              if (legObservedAts !== undefined) {
                return yield* observationUnavailable(
                  'Valkey broker snapshot leg override targets an order without legs',
                )
              }
            } else if (legObservedAts !== undefined && legObservedAts.length !== coreLegs.length) {
              return yield* observationUnavailable(
                'Valkey broker snapshot leg override count disagrees with order legs',
              )
            }
            const prevRow = prevOrderRows?.[orderCursor]
            if (prevRow !== undefined && prevRow.value.observedAt === observedAt) {
              const prevEvidence = prevRow.evidence
              let evidenceMatches = false
              if (prevEvidence === evidence || prevEvidence === matchedPrevEvidence) {
                evidenceMatches = true
              } else if (prevEvidence !== mismatchedPrevEvidence) {
                if (evidenceEquals(prevEvidence, evidence)) {
                  matchedPrevEvidence = prevEvidence
                  evidenceMatches = true
                } else {
                  mismatchedPrevEvidence = prevEvidence
                }
              }
              if (evidenceMatches) {
                let legsMatch = true
                if (coreLegs !== undefined) {
                  const prevLegs = prevRow.value.legs
                  if (prevLegs === undefined || prevLegs.length !== coreLegs.length) {
                    legsMatch = false
                  } else {
                    for (let legIdx = 0; legIdx < coreLegs.length; legIdx++) {
                      const expectedLegObservedAt =
                        legObservedAts !== undefined ? legObservedAts[legIdx]! : evidence.observedAt
                      if (prevLegs[legIdx]!.observedAt !== expectedLegObservedAt) {
                        legsMatch = false
                        break
                      }
                    }
                  }
                }
                if (legsMatch) {
                  builtOrderRows[orderCursor] = prevRow
                  continue
                }
              }
            }
            const { legs: _coreLegs, ...orderBase } = orderCore
            let materializedOrder: Order
            if (coreLegs === undefined) {
              materializedOrder = { ...orderBase, observedAt }
            } else {
              const materializedLegs: Order[] = Array.from({ length: coreLegs.length })
              for (let legIdx = 0; legIdx < coreLegs.length; legIdx++) {
                materializedLegs[legIdx] = {
                  ...coreLegs[legIdx]!,
                  observedAt: legObservedAts !== undefined ? legObservedAts[legIdx]! : evidence.observedAt,
                }
              }
              materializedOrder = { ...orderBase, observedAt, legs: materializedLegs }
            }
            builtOrderRows[orderCursor] = { value: materializedOrder, evidence }
          }
          if (orderCursor < core.orders.length) yield* yieldToEventLoop
        }
      }
      if (overrides !== undefined && overrideCursor !== overrides.length) {
        return yield* observationUnavailable(
          'Valkey broker snapshot envelope has unconsumed order observedAt overrides',
        )
      }
      yield* freezeMaterializationEffect(builtOrderRows)
      yield* freezeMaterializationEffect(h.orderEvidenceRuns)
      if (h.orderObservedAtOverrides !== undefined) {
        yield* freezeMaterializationEffect(h.orderObservedAtOverrides)
      }
      history.lastOrders = {
        evidences: h.orderEvidences,
        runs: h.orderEvidenceRuns,
        overrides: h.orderObservedAtOverrides,
        rows: builtOrderRows,
      }
      orderRows = builtOrderRows
    }

    const materialized: ObservedBrokerSnapshot = {
      snapshot: {
        account: envelope.snapshot.account,
        positions: envelope.snapshot.positions,
        history: {
          orders: { rows: orderRows, observedAt: h.ordersObservedAt },
          fills,
          fees,
        },
      },
      configuration: envelope.configuration,
      openOrders: envelope.openOrders,
      recentOrders: envelope.recentOrders,
      recentFills: envelope.recentFills,
      pendingCashFeeCount: envelope.pendingCashFeeCount,
      startedAt: envelope.startedAt,
      completedAt: envelope.completedAt,
      observedAt: envelope.observedAt,
    }
    yield* freezeVerifiedBrokerObservationEffect(materialized)
    return materialized
  })
