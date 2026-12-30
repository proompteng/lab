import { Schema } from 'effect'

import { AccountingTransactionSchema } from '../accounting/schema'
import {
  BrokerEventInputSchema,
  FillEventInputSchema,
  PositionSnapshotInputSchema,
  ValuationInputSchema,
} from '../broker/observations'
import { BrokerEnvironmentSchema, BrokerProviderSchema } from '../broker/identity'
import {
  AccountingReceiptSchema,
  Authority,
  BrokerEventSchema,
  KillState,
  ReconciliationStatus,
  ValuationSchema,
} from './contracts'
import {
  Sha256Schema as Sha256,
  StrictNonEmptyStringSchema as NonEmptyString,
  UtcInstantSchema as UtcInstant,
  UtcDatabaseInstantSchema,
  UtcSourceTimestampSchema,
  strictParseOptions,
} from '../schemas'
import { JEV_PROTOCOL_VERSIONS } from '../jev/protocol-registry'
import { AccountingReceiptRowSchema, AccountingTransactionRowSchema } from '../reconciliation/accounting-rows'

const archivedJevProtocolVersions = [
  'bayn.jev.protocol.v1',
  'bayn.jev.protocol.v2',
  'bayn.jev.protocol.v3',
  'bayn.jev.protocol.v4',
  'bayn.jev.protocol.v5',
  'bayn.jev.protocol.v6',
  'bayn.jev.protocol.v7',
  'bayn.jev.protocol.v8',
  'bayn.jev.protocol.v9',
  'bayn.jev.protocol.v10',
  'bayn.jev.protocol.v11',
  'bayn.jev.protocol.v12',
  'bayn.jev.protocol.v13',
  'bayn.jev.protocol.v14',
  'bayn.jev.protocol.v15',
  'bayn.jev.protocol.v16',
  'bayn.jev.protocol.v17',
  'bayn.jev.protocol.v18',
  'bayn.jev.protocol.v19',
  'bayn.jev.protocol.v20',
  'bayn.jev.protocol.v21',
  'bayn.jev.protocol.v22',
  'bayn.jev.protocol.v23',
  'bayn.jev.protocol.v24',
  'bayn.jev.protocol.v25',
  'bayn.jev.protocol.v26',
  'bayn.jev.protocol.v27',
  'bayn.jev.protocol.v28',
  'bayn.jev.protocol.v29',
  'bayn.jev.protocol.v30',
  'bayn.jev.protocol.v31',
  'bayn.jev.protocol.v32',
  'bayn.jev.protocol.v33',
  'bayn.jev.protocol.v34',
  'bayn.jev.protocol.v35',
  'bayn.jev.protocol.v36',
  'bayn.jev.protocol.v37',
  'bayn.jev.protocol.v38',
  'bayn.jev.protocol.v39',
] as const

export const EventKind = Schema.Literals(['ACCOUNT', 'POSITION', 'ORDER', 'FILL'])
export const EventRow = Schema.Struct({
  event_id: Sha256,
  event_kind: EventKind,
  content_hash: Sha256,
  source_sequence: Schema.String,
})
export type EventRow = typeof EventRow.Type

export const HistoryEventRow = Schema.Struct({
  ...EventRow.fields,
  source_event_id: NonEmptyString,
  payload_exists: Schema.Boolean,
  accounting_complete: Schema.Boolean,
})
export type HistoryEventRow = typeof HistoryEventRow.Type

export const CurrentOrderVersionRow = Schema.Struct({
  event_id: Sha256,
  content_hash: Sha256,
  broker_order_id: NonEmptyString,
  source_event_id: NonEmptyString,
  source_sequence: Schema.String,
  broker_updated_at: UtcSourceTimestampSchema,
})
export type CurrentOrderVersionRow = typeof CurrentOrderVersionRow.Type

export const CompleteHistoryFingerprintRow = Schema.Tuple([
  Schema.Struct({
    tables_fp: Schema.String,
    orders_fp: Schema.String,
    fills_fp: Schema.String,
    tx_fp: Schema.String,
    rcpt_fp: Schema.String,
    events_fp: Schema.String,
  }),
])
export type CompleteHistoryFingerprintRow = (typeof CompleteHistoryFingerprintRow.Type)[0]

export const CompleteHistorySteadyStateRow = Schema.Struct({
  kind: Schema.Literals(['ORDER', 'FILL', 'FP']),
  mismatch_key: Schema.NullOr(Schema.String),
  tables_fp: Schema.NullOr(Schema.String),
  orders_fp: Schema.NullOr(Schema.String),
  fills_fp: Schema.NullOr(Schema.String),
  tx_fp: Schema.NullOr(Schema.String),
  rcpt_fp: Schema.NullOr(Schema.String),
  events_fp: Schema.NullOr(Schema.String),
})
export type CompleteHistorySteadyStateRow = typeof CompleteHistorySteadyStateRow.Type

export const LastSequenceRow = Schema.Tuple([Schema.Struct({ last_sequence: Schema.String })])
export const FillBatchLookupRow = Schema.Struct({
  source_event_id: Schema.NullOr(NonEmptyString),
  event_id: Schema.NullOr(Sha256),
  event_kind: Schema.NullOr(EventKind),
  content_hash: Schema.NullOr(Sha256),
  source_sequence: Schema.NullOr(Schema.String),
  last_sequence: Schema.String,
})
export type FillBatchLookupRow = typeof FillBatchLookupRow.Type
export const UnresolvedFillRow = Schema.Struct({
  event_id: Sha256,
  source_timestamp: UtcSourceTimestampSchema,
  fill_id: NonEmptyString,
})
export type UnresolvedFillRow = typeof UnresolvedFillRow.Type
export const SymbolPositionBatchRow = Schema.Struct({
  kind: Schema.Literals(['BASE', 'TAIL']),
  symbol: Schema.String,
  broker_event_id: Schema.NullOr(Sha256),
  source_timestamp: Schema.NullOr(UtcSourceTimestampSchema),
  fill_id: Schema.NullOr(NonEmptyString),
  quantity_atoms: Schema.String,
  cost_micros: Schema.String,
})
export type SymbolPositionBatchRow = typeof SymbolPositionBatchRow.Type
export const InventoryDebitBatchRow = Schema.Struct({
  symbol: Schema.String,
  occurred_at: Schema.String,
  quantity_atoms: Schema.String,
  cost_micros: Schema.String,
})
export type InventoryDebitBatchRow = typeof InventoryDebitBatchRow.Type
export const IntentProtectionBatchRow = Schema.Struct({
  intent_id: Schema.String,
  symbol: Schema.String,
  protection: Schema.NullOr(Schema.Struct({ _tag: Schema.String })),
})
export type IntentProtectionBatchRow = typeof IntentProtectionBatchRow.Type
export const PositionCostRow = Schema.Tuple([
  Schema.Struct({ quantity_atoms: Schema.String, cost_micros: Schema.String }),
])
export const UnresolvedPredecessorRow = Schema.Tuple([Schema.Struct({ unresolved: Schema.Boolean })])
export const AccountBaselineRow = Schema.Tuple([Schema.Struct({ exists: Schema.Boolean })])
export const AccountRow = Schema.Tuple([
  Schema.Struct({
    event_id: Sha256,
    account_id: NonEmptyString,
    cash_micros: Schema.String,
    observed_at: Schema.Date,
  }),
])
export type AccountRow = (typeof AccountRow.Type)[0]

export const PositionRow = Schema.Struct({
  event_id: Sha256,
  account_id: NonEmptyString,
  source_event_id: NonEmptyString,
  symbol: Schema.String,
  market_value_micros: Schema.String,
  observed_at: Schema.Date,
})
export type PositionRow = typeof PositionRow.Type

export const PositionSnapshotRow = Schema.Struct({
  snapshot_id: Sha256,
  schema_version: Schema.Literal('bayn.paper-position-snapshot.v1'),
  account_id: NonEmptyString,
  source_hash: Sha256,
  observed_at: Schema.Date,
  position_count: Schema.Int,
  content_hash: Sha256,
})
export type PositionSnapshotRow = typeof PositionSnapshotRow.Type

export const EventIdRow = Schema.Struct({ event_id: Sha256 })
export type EventIdRow = typeof EventIdRow.Type

export const SnapshotIdRow = Schema.Struct({ snapshot_id: Sha256 })
export const ValuationRow = Schema.Struct({
  schema_version: Schema.Literal('bayn.paper-valuation.v1'),
  valuation_id: Sha256,
  account_id: NonEmptyString,
  source_hash: Sha256,
  cash_micros: Schema.String,
  long_market_value_micros: Schema.String,
  short_market_value_micros: Schema.String,
  equity_micros: Schema.String,
  as_of: Schema.Date,
})
export type ValuationRow = typeof ValuationRow.Type

export const EnsureAuthorityGenerationInputSchema = Schema.Struct({
  generationHash: Sha256,
  maximum: Schema.Enum(Authority),
  preserveCyclePlanHash: Schema.optionalKey(Sha256),
  feeRecoveryRequestHash: Schema.optionalKey(Sha256),
})
export const AuthorityStateRow = Schema.Struct({
  schema_version: Schema.Literal('bayn.paper-authority.v1'),
  generation_hash: Sha256,
  maximum: Schema.Enum(Authority),
  effective: Schema.Enum(Authority),
  kill_state: Schema.Enum(KillState),
  reason: Schema.NullOr(NonEmptyString),
  version: Schema.String,
  updated_at: UtcDatabaseInstantSchema,
})
export type AuthorityStateRow = typeof AuthorityStateRow.Type

export const AuthorityStateObservationRow = Schema.Struct({
  ...AuthorityStateRow.fields,
  observed_at: Schema.Date,
})
export type AuthorityStateObservationRow = typeof AuthorityStateObservationRow.Type

export const AuthorityStateRows = Schema.Array(AuthorityStateRow).check(Schema.isMaxLength(1))
export const AuthorityStateObservationRows = Schema.Array(AuthorityStateObservationRow).check(Schema.isMaxLength(1))
export const AuthorityGenerationRow = Schema.Struct({
  generation_hash: Sha256,
  activation_schema_version: Schema.NullOr(
    Schema.Literals(['bayn.paper-authority-generation.v2', 'bayn.paper-authority-generation.v3']),
  ),
  previous_generation_hash: Schema.NullOr(Sha256),
  maximum: Schema.Enum(Authority),
  authority_version: Schema.String,
  broker_identity_schema_version: Schema.NullOr(Schema.Literal('bayn.broker-identity.v2')),
  broker_identity_hash: Schema.NullOr(Sha256),
  broker_provider: Schema.NullOr(BrokerProviderSchema),
  broker_environment: Schema.NullOr(BrokerEnvironmentSchema),
  qualification_run_id: Schema.NullOr(Sha256),
  qualification_lock_id: Schema.NullOr(Sha256),
  qualification_result_hash: Schema.NullOr(Sha256),
  protocol_hash: Schema.NullOr(Sha256),
  qualification_execution_policy_hash: Schema.NullOr(Sha256),
  qualification_source_revision: Schema.NullOr(Schema.String),
  qualification_image_repository: Schema.NullOr(NonEmptyString),
  qualification_image_digest: Schema.NullOr(Schema.String),
  activation_source_revision: Schema.NullOr(Schema.String),
  activation_image_repository: Schema.NullOr(NonEmptyString),
  activation_image_digest: Schema.NullOr(Schema.String),
  strategy_name: Schema.NullOr(
    Schema.Literals(['risk-balanced-trend', 'opening-drive-momentum', 'intraday-momentum', 'jev']),
  ),
  strategy_behavior_hash: Schema.NullOr(Sha256),
  strategy_parameter_hash: Schema.NullOr(Sha256),
  strategy_parameter_schema_version: Schema.NullOr(
    Schema.Literals([
      'bayn.risk-balanced-trend.protocol.v3',
      'bayn.risk-balanced-trend.protocol.v4',
      'bayn.opening-drive.protocol.v2',
      'bayn.intraday-momentum.protocol.v1',
      'bayn.intraday-momentum.protocol.v2',
      'bayn.intraday-momentum.protocol.v3',
      ...archivedJevProtocolVersions,
      ...JEV_PROTOCOL_VERSIONS,
      'bayn.entry-ablation-policy.v1',
      'bayn.repeated-momentum-policy.v1',
      'bayn.intraday-alpha-policy.v1',
      'bayn.intraday-alpha-policy.v2',
      'bayn.intraday-alpha-policy.v3',
      'bayn.intraday-alpha-policy.v4',
    ]),
  ),
  account_id: Schema.NullOr(NonEmptyString),
  risk_policy_hash: Schema.NullOr(Sha256),
  proof_plan_hash: Schema.NullOr(Sha256),
  reconciliation_id: Schema.NullOr(Sha256),
  reconciliation_content_hash: Schema.NullOr(Sha256),
  research_plan_hash: Schema.NullOr(Sha256),
  strategy_protocol_hash: Schema.NullOr(Sha256),
  activated_at: Schema.Date,
})
export type AuthorityGenerationRow = typeof AuthorityGenerationRow.Type

export const AuthorityGenerationRows = Schema.Array(AuthorityGenerationRow).check(Schema.isMaxLength(1))
export const ActivationReconciliationRow = Schema.Struct({
  reconciliation_id: Sha256,
  account_id: NonEmptyString,
  content_hash: Sha256,
  status: Schema.Enum(ReconciliationStatus),
  reconciled_at: Schema.Date,
})
export type ActivationReconciliationRow = typeof ActivationReconciliationRow.Type

export const ActivationReconciliationRows = Schema.Array(ActivationReconciliationRow).check(Schema.isMaxLength(1))
export const MutationBaselineRow = Schema.Tuple([
  Schema.Struct({
    unresolved_count: Schema.Int,
    latest_mutation_at: Schema.NullOr(Schema.Date),
  }),
])
export const DatabaseInstantRow = Schema.Tuple([Schema.Struct({ activated_at: UtcSourceTimestampSchema })])
export const AuthorityRestrictionInput = Schema.Struct({ reason: NonEmptyString, updatedAt: UtcInstant })

export const decodeEventInput = Schema.decodeUnknownEffect(BrokerEventInputSchema, strictParseOptions)

export const decodeFillInput = Schema.decodeUnknownEffect(FillEventInputSchema, strictParseOptions)

export const decodePositionSnapshotInput = Schema.decodeUnknownEffect(PositionSnapshotInputSchema, strictParseOptions)

export const decodeValuationInput = Schema.decodeUnknownEffect(ValuationInputSchema, strictParseOptions)

export const decodeEventRows = Schema.decodeUnknownEffect(Schema.Array(EventRow), strictParseOptions)

export const decodeHistoryEventRows = Schema.decodeUnknownEffect(Schema.Array(HistoryEventRow), strictParseOptions)
export const decodeCurrentOrderVersionRows = Schema.decodeUnknownEffect(
  Schema.Array(CurrentOrderVersionRow),
  strictParseOptions,
)
export const decodeCompleteHistoryFingerprintRows = Schema.decodeUnknownEffect(
  CompleteHistoryFingerprintRow,
  strictParseOptions,
)
export const decodeCompleteHistorySteadyStateRows = Schema.decodeUnknownEffect(
  Schema.Array(CompleteHistorySteadyStateRow),
  strictParseOptions,
)

export const decodeLastSequence = Schema.decodeUnknownEffect(LastSequenceRow, strictParseOptions)

export const decodeFillBatchLookupRows = Schema.decodeUnknownEffect(
  Schema.Array(FillBatchLookupRow),
  strictParseOptions,
)

export const decodeUnresolvedFillRows = Schema.decodeUnknownEffect(Schema.Array(UnresolvedFillRow), strictParseOptions)

export const decodeSymbolPositionBatchRows = Schema.decodeUnknownEffect(
  Schema.Array(SymbolPositionBatchRow),
  strictParseOptions,
)

export const decodeInventoryDebitBatchRows = Schema.decodeUnknownEffect(
  Schema.Array(InventoryDebitBatchRow),
  strictParseOptions,
)

export const decodeIntentProtectionBatchRows = Schema.decodeUnknownEffect(
  Schema.Array(IntentProtectionBatchRow),
  strictParseOptions,
)

export const decodePositionCost = Schema.decodeUnknownEffect(PositionCostRow, strictParseOptions)

export const decodeUnresolvedPredecessor = Schema.decodeUnknownEffect(UnresolvedPredecessorRow, strictParseOptions)

export const decodeAccountBaseline = Schema.decodeUnknownEffect(AccountBaselineRow, strictParseOptions)

export const decodeAccountId = Schema.decodeUnknownEffect(NonEmptyString, strictParseOptions)

export const decodeTransactionRows = Schema.decodeUnknownEffect(
  Schema.Array(AccountingTransactionRowSchema),
  strictParseOptions,
)

export const decodeReceiptRows = Schema.decodeUnknownEffect(
  Schema.Array(AccountingReceiptRowSchema),
  strictParseOptions,
)

export const decodeAccountRows = Schema.decodeUnknownEffect(AccountRow, strictParseOptions)

export const decodePositionRows = Schema.decodeUnknownEffect(Schema.Array(PositionRow), strictParseOptions)

export const decodePositionSnapshotRows = Schema.decodeUnknownEffect(
  Schema.Array(PositionSnapshotRow),
  strictParseOptions,
)

export const decodeEventIdRows = Schema.decodeUnknownEffect(Schema.Array(EventIdRow), strictParseOptions)

export const decodeSnapshotIdRows = Schema.decodeUnknownEffect(Schema.Array(SnapshotIdRow), strictParseOptions)

export const decodeValuationRows = Schema.decodeUnknownEffect(Schema.Array(ValuationRow), strictParseOptions)

export const decodeEnsureAuthorityGenerationInput = Schema.decodeUnknownEffect(
  EnsureAuthorityGenerationInputSchema,
  strictParseOptions,
)

export const decodeAuthorityStateRows = Schema.decodeUnknownEffect(AuthorityStateRows, strictParseOptions)

export const decodeAuthorityStateObservationRows = Schema.decodeUnknownEffect(
  AuthorityStateObservationRows,
  strictParseOptions,
)

export const decodeAuthorityGenerationRows = Schema.decodeUnknownEffect(AuthorityGenerationRows, strictParseOptions)

export const decodeActivationReconciliationRows = Schema.decodeUnknownEffect(
  ActivationReconciliationRows,
  strictParseOptions,
)

export const decodeMutationBaseline = Schema.decodeUnknownEffect(MutationBaselineRow, strictParseOptions)

export const decodeDatabaseInstant = Schema.decodeUnknownEffect(DatabaseInstantRow, strictParseOptions)

export const decodeBrokerEvent = Schema.decodeUnknownEffect(BrokerEventSchema, strictParseOptions)

export const decodeReceipt = Schema.decodeUnknownEffect(AccountingReceiptSchema, strictParseOptions)

export const decodeValuation = Schema.decodeUnknownEffect(ValuationSchema, strictParseOptions)

export const decodeTransaction = Schema.decodeUnknownEffect(AccountingTransactionSchema, strictParseOptions)

export const decodeAuthorityRestriction = Schema.decodeUnknownEffect(AuthorityRestrictionInput, strictParseOptions)
