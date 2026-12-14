import type { ForwardPerformanceExecutionEvidence, ForwardPerformanceMarketVolumeRequest } from '../model'
import { Result, Schema } from 'effect'
import {
  CycleDecisionDocumentSchema,
  decodeRetainedJevExecutionDecisionDocument,
  executionCycleDecisionSchemaVersion,
} from '../../shadow-decision-contract'
import { strictParseOptions } from '../../schemas'
import { legacyExecutionAuthorityToken } from '../../execution/legacy-wire'
import { isBracketProtection, isOcoProtection } from '../../execution/contracts'
import {
  CycleDecisionRow,
  CycleDecisionJsonRow,
  FillExecutionRow,
  IntentExecutionRow,
  MarketVolumeBindingRow,
  OrderExecutionRow,
  NativeProtectionOrderRow,
  type VerifiedCycleDecisionRow,
} from './model'

const RetainedJevProtocolPrefix = Schema.Struct({
  schemaVersion: Schema.Literals(['bayn.jev.protocol.v38', 'bayn.jev.protocol.v39']),
})
const RetainedJevDecisionPrefix = Schema.Struct({
  schemaVersion: Schema.Literal(executionCycleDecisionSchemaVersion),
  mode: Schema.Literal(legacyExecutionAuthorityToken),
  strategyDecision: Schema.Union([
    Schema.Struct({
      schemaVersion: Schema.Literals([
        'bayn.jev-entry-target.v7',
        'bayn.entry-ablation-target.v1',
        'bayn.repeated-momentum-target.v1',
      ]),
      evidence: Schema.Struct({ observation: Schema.Struct({ protocol: RetainedJevProtocolPrefix }) }),
    }),
    Schema.Struct({
      schemaVersion: Schema.Literal('bayn.jev-exit-target.v5'),
      evidence: Schema.Struct({ protocol: RetainedJevProtocolPrefix }),
    }),
  ]),
})

export const verifyPerformanceDecisions = (rows: readonly (typeof CycleDecisionRow.Type)[]) => {
  const verifiedRows: VerifiedCycleDecisionRow[] = []
  const unverifiedDecisionHashes: string[] = []
  for (const row of rows) {
    // This prefix only selects the complete verifier; the original evidence still passes every strict check.
    const retained = Schema.decodeUnknownResult(RetainedJevDecisionPrefix, { onExcessProperty: 'ignore' })(row.document)
    const decoded = Result.isSuccess(retained)
      ? decodeRetainedJevExecutionDecisionDocument(row.document)
      : Schema.decodeUnknownResult(CycleDecisionDocumentSchema, strictParseOptions)(row.document)
    if (decoded._tag === 'Failure') unverifiedDecisionHashes.push(row.decision_hash)
    else verifiedRows.push({ ...row, document: decoded.success })
  }
  return { verifiedRows, unverifiedDecisionHashes: [...new Set(unverifiedDecisionHashes)].sort() }
}

const decodeDecisionJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown))

/** Keep the PostgreSQL JSON text opaque until its owning verifier, avoiding a deep cross-thread clone. */
export const verifyPerformanceDecisionJson = (
  row: typeof CycleDecisionJsonRow.Type,
): ReturnType<typeof verifyPerformanceDecisions> => {
  const { document_json: _json, ...metadata } = row
  if (row.document_json === null) return verifyPerformanceDecisions([{ ...metadata, document: null }])
  const parsed = decodeDecisionJson(row.document_json)
  if (Result.isFailure(parsed)) return { verifiedRows: [], unverifiedDecisionHashes: [row.decision_hash] }
  return verifyPerformanceDecisions([{ ...metadata, document: parsed.success }])
}

export const uniqueRows = <Row>(rows: readonly Row[], key: (row: Row) => string): ReadonlyMap<string, Row | null> => {
  const byKey = new Map<string, Row | null>()
  for (const row of rows) {
    const identity = key(row)
    byKey.set(identity, byKey.has(identity) ? null : row)
  }
  return byKey
}

export const intentExecutionKey = (input: {
  readonly cycleId: string
  readonly decisionHash: string
  readonly accountId: string
  readonly symbol: string
  readonly side: 'BUY' | 'SELL'
  readonly quantityAtoms: string
  readonly replanGenerationHash?: string
  readonly createdAt: string
}): string =>
  JSON.stringify([
    input.cycleId,
    input.decisionHash,
    input.accountId,
    input.symbol,
    input.side,
    input.quantityAtoms,
    input.replanGenerationHash ?? null,
    input.createdAt,
  ])

export const indexExecutionEvidence = (
  intentRows: readonly (typeof IntentExecutionRow.Type)[],
  orderRows: readonly (typeof OrderExecutionRow.Type)[],
  fillRows: readonly (typeof FillExecutionRow.Type)[],
  nativeOrderRows: readonly (typeof NativeProtectionOrderRow.Type)[] = [],
) => {
  const intents = uniqueRows(intentRows, (row) =>
    intentExecutionKey({
      cycleId: row.cycle_id,
      decisionHash: row.decision_hash,
      accountId: row.account_id,
      symbol: row.symbol,
      side: row.side,
      quantityAtoms: row.quantity_atoms,
      ...(row.replan_generation_hash === null ? {} : { replanGenerationHash: row.replan_generation_hash }),
      createdAt: row.created_at.toISOString(),
    }),
  )
  const orders = uniqueRows(orderRows, (row) => row.intent_id)
  const fills = new Map<string, (typeof FillExecutionRow.Type)[]>()
  for (const row of fillRows) {
    const found = fills.get(row.intent_id)
    if (found === undefined) fills.set(row.intent_id, [row])
    else found.push(row)
  }

  const nativeOrders = new Map<string, (typeof NativeProtectionOrderRow.Type)[]>()
  for (const row of nativeOrderRows) {
    const intentId = row.order.intentId
    if (intentId === undefined) continue
    const group = nativeOrders.get(intentId)
    if (group === undefined) nativeOrders.set(intentId, [row])
    else group.push(row)
  }
  return { intents, orders, fills, nativeOrders }
}

export const executionEvidenceFromRows = (
  decisionRows: readonly VerifiedCycleDecisionRow[],
  { intents, orders, fills, nativeOrders }: ReturnType<typeof indexExecutionEvidence>,
): readonly ForwardPerformanceExecutionEvidence[] => {
  const evidence: ForwardPerformanceExecutionEvidence[] = []
  for (const row of decisionRows) {
    const document = row.document
    if (document.targetPlan.status !== 'PLANNED') continue
    const replanGenerationHash =
      document.mode === legacyExecutionAuthorityToken ? document.replanGenerationHash : undefined
    for (const [targetIndex, target] of document.targetPlan.intentTargets.entries()) {
      const matchingReferences = document.targetPlan.targets.filter((candidate) => candidate.symbol === target.symbol)
      const reference = matchingReferences.length === 1 ? matchingReferences[0] : undefined
      const intentRow = intents.get(
        intentExecutionKey({
          cycleId: row.cycle_id,
          decisionHash: document.bindings.strategyDecisionHash,
          accountId: document.bindings.accountId,
          symbol: target.symbol,
          side: target.side,
          quantityAtoms: target.quantityAtoms,
          ...(replanGenerationHash === undefined ? {} : { replanGenerationHash }),
          createdAt: document.createdAt,
        }),
      )
      const intentId = intentRow === undefined || intentRow === null ? '' : intentRow.intent_id
      const orderRow = orders.get(intentId)
      const risk = document.deltaRisk[targetIndex]
      const protection = risk?.protection
      const group = nativeOrders.get(intentId) ?? []
      const hasNativeProtection = isBracketProtection(protection) || isOcoProtection(protection)
      const fillEvidence = (fills.get(intentId) ?? []).map((fill) => ({
        ...(hasNativeProtection && fill.source_sequence !== undefined ? { sourceSequence: fill.source_sequence } : {}),
        brokerEventId: fill.event_id,
        fillId: fill.fill_id,
        brokerOrderId: fill.broker_order_id,
        clientOrderId: fill.client_order_id,
        intentId: fill.intent_id,
        accountId: fill.account_id,
        symbol: fill.symbol,
        side: fill.side,
        quantityAtoms: fill.quantity_atoms,
        priceAtoms: fill.price_atoms,
        feeMicros: fill.fee_micros,
        sourceTimestamp: fill.source_timestamp,
        occurredAt: fill.occurred_at.toISOString(),
        observedAt: fill.observed_at.toISOString(),
      }))
      evidence.push({
        cycleId: row.cycle_id,
        decisionDocumentHash:
          row.decision_hash === document.contentHash &&
          document.bindings.cycleId === row.cycle_id &&
          document.createdAt === row.created_at.toISOString()
            ? document.contentHash
            : '',
        decisionHash: document.bindings.strategyDecisionHash,
        decisionCreatedAt: document.createdAt,
        intentId,
        accountId: document.bindings.accountId,
        symbol: target.symbol,
        side: target.side,
        plannedQuantityAtoms: target.quantityAtoms,
        ...(reference === undefined ? {} : { referencePriceMicros: reference.referencePriceMicros }),
        ...(intentRow === undefined || intentRow === null || intentRow.terminal_outcome === null
          ? {}
          : {
              intent: {
                intentId: intentRow.intent_id,
                accountId: intentRow.account_id,
                clientOrderId: intentRow.client_order_id,
                cycleId: intentRow.cycle_id,
                decisionHash: intentRow.decision_hash,
                symbol: intentRow.symbol,
                side: intentRow.side,
                quantityAtoms: intentRow.quantity_atoms,
                notionalLimitMicros: intentRow.notional_limit_micros,
                terminalOutcome: intentRow.terminal_outcome,
                createdAt: intentRow.created_at.toISOString(),
                updatedAt: intentRow.updated_at.toISOString(),
              },
            }),
        ...(orderRow === undefined || orderRow === null
          ? {}
          : {
              terminalOrder: {
                eventId: orderRow.event_id,
                brokerOrderId: orderRow.broker_order_id,
                clientOrderId: orderRow.client_order_id,
                intentId: orderRow.intent_id,
                accountId: orderRow.account_id,
                symbol: orderRow.symbol,
                side: orderRow.side,
                ...(orderRow.quantity_atoms === null ? {} : { quantityAtoms: orderRow.quantity_atoms }),
                ...(orderRow.notional_micros === null ? {} : { notionalMicros: orderRow.notional_micros }),
                filledQuantityAtoms: orderRow.filled_quantity_atoms,
                status: orderRow.status,
                occurredAt: orderRow.occurred_at.toISOString(),
                observedAt: orderRow.observed_at.toISOString(),
              },
            }),
        fills:
          hasNativeProtection && orderRow !== undefined && orderRow !== null
            ? fillEvidence.filter((fill) => fill.brokerOrderId === orderRow.broker_order_id)
            : fillEvidence,
        ...(hasNativeProtection && risk !== undefined && protection !== undefined
          ? {
              nativeProtection: {
                schemaVersion: 'bayn.forward-performance-native-protection.v1' as const,
                target,
                limitPriceMicros: risk.limitPriceMicros,
                protection,
                authorityGenerationHash:
                  'authorityGenerationHash' in document.bindings ? document.bindings.authorityGenerationHash : '',
                orders: group.map((native) => ({
                  eventId: native.event_id,
                  occurredAt: native.occurred_at.toISOString(),
                  order: native.order,
                  ...(native.be30 === undefined ? {} : { be30: native.be30 }),
                })),
                fills:
                  orderRow === undefined || orderRow === null
                    ? []
                    : fillEvidence.filter((fill) => fill.brokerOrderId !== orderRow.broker_order_id),
              },
            }
          : {}),
      })
    }
  }
  return evidence
}

export const marketVolumeRequestsFromRows = (
  executionEvidence: readonly Pick<ForwardPerformanceExecutionEvidence, 'cycleId' | 'symbol'>[],
  bindingRows: readonly (typeof MarketVolumeBindingRow.Type)[],
  evidenceCutoffAt: string | undefined,
): readonly ForwardPerformanceMarketVolumeRequest[] => {
  if (evidenceCutoffAt === undefined) return []
  const bindings = uniqueRows(bindingRows, (row) => row.cycle_id)
  const requests = new Map<string, ForwardPerformanceMarketVolumeRequest>()
  for (const execution of executionEvidence) {
    const binding = bindings.get(execution.cycleId)
    if (
      binding === undefined ||
      binding === null ||
      binding.snapshot_id !== binding.manifest.snapshotId ||
      !binding.manifest.symbols.includes(execution.symbol)
    ) {
      continue
    }
    const base = {
      cycleId: execution.cycleId,
      decisionSnapshotId: binding.snapshot_id,
      symbol: execution.symbol,
      executionSessionDate: binding.execution_session_date,
      windowOpenedAt: binding.execution_open_at.toISOString(),
      windowClosedAt: binding.execution_close_at.toISOString(),
      evidenceCutoffAt,
    }
    const manifest = binding.manifest
    const request: ForwardPerformanceMarketVolumeRequest =
      manifest.schemaVersion === 'bayn.intraday-market-snapshot.v1' ||
      manifest.schemaVersion === 'bayn.streaming-market-snapshot.v1'
        ? {
            ...base,
            sourceFeed: manifest.feed,
            decisionSnapshotAsOfSession: manifest.sessionDate,
            decisionManifest: manifest,
          }
        : {
            ...base,
            decisionSnapshotAsOfSession: manifest.asOfSession,
            universeId: manifest.universeId,
            universeSymbolHash: manifest.universeSymbolHash,
            symbols: manifest.symbols,
            requestedStart: manifest.requestedStart,
            calendarVersion: manifest.calendarVersion,
            source: manifest.source,
            sourceFeed: manifest.sourceFeed,
            adjustment: manifest.adjustment,
          }
    requests.set(JSON.stringify([request.cycleId, request.symbol]), request)
  }
  return [...requests.values()].sort((left, right) => {
    const leftKey = JSON.stringify([left.executionSessionDate, left.cycleId, left.symbol])
    const rightKey = JSON.stringify([right.executionSessionDate, right.cycleId, right.symbol])
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0
  })
}
