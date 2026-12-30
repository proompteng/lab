import * as Statement from 'effect/sql/Statement'

export type JsonbPathSegments = readonly [string, ...string[]]

const SAFE_COLUMN_PATTERN = /^[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)?$/
const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9_]+$/

const assertSafeColumn = (column: string): string => {
  if (!SAFE_COLUMN_PATTERN.test(column)) {
    throw new RangeError(`Invalid SQL JSONB column reference: ${JSON.stringify(column)}`)
  }
  return column
}

const assertSafePath = (path: JsonbPathSegments): JsonbPathSegments => {
  for (const segment of path) {
    if (!SAFE_SEGMENT_PATTERN.test(segment)) {
      throw new RangeError(`Invalid SQL JSONB path segment: ${JSON.stringify(segment)}`)
    }
  }
  return path
}

const buildJsonbFragment = (column: string, path: JsonbPathSegments, mode: 'text' | 'value'): Statement.Fragment => {
  const safeColumn = assertSafeColumn(column)
  const safePath = assertSafePath(path)
  if (safePath.length === 1) {
    const operator = mode === 'text' ? '->>' : '->'
    return Statement.fragment([Statement.identifier(safeColumn), Statement.literal(` ${operator} '${safePath[0]}'`)])
  }
  const operator = mode === 'text' ? '#>>' : '#>'
  return Statement.fragment([
    Statement.identifier(safeColumn),
    Statement.literal(` ${operator} '{${safePath.join(',')}}'`),
  ])
}

/** Extracts a JSONB path as `text` (`->>` for top-level keys, `#>>` for nested paths). */
export const jsonbText = (column: string, path: JsonbPathSegments): Statement.Fragment =>
  buildJsonbFragment(column, path, 'text')

/** Extracts a JSONB path as `jsonb` (`->` for top-level keys, `#>` for nested paths). */
export const jsonbValue = (column: string, path: JsonbPathSegments): Statement.Fragment =>
  buildJsonbFragment(column, path, 'value')

/** Extracts a JSONB text path cast to `timestamptz`. */
export const jsonbTimestamptz = (column: string, path: JsonbPathSegments): Statement.Fragment =>
  Statement.fragment([Statement.literal('('), ...jsonbText(column, path).segments, Statement.literal(')::timestamptz')])

/** Extracts a JSONB text path cast to `numeric`. */
export const jsonbNumeric = (column: string, path: JsonbPathSegments): Statement.Fragment =>
  Statement.fragment([Statement.literal('('), ...jsonbText(column, path).segments, Statement.literal(')::numeric')])

/** Extracts a JSONB text path cast to `integer`. */
export const jsonbInteger = (column: string, path: JsonbPathSegments): Statement.Fragment =>
  Statement.fragment([Statement.literal('('), ...jsonbText(column, path).segments, Statement.literal(')::integer')])

/** Canonical JSONB paths inside `autonomous_cycle_shadow_decisions.document`. */
export const DecisionDocumentPaths = {
  mode: ['mode'],
  dispatchable: ['dispatchable'],
  createdAt: ['createdAt'],
  orderedIntentIds: ['orderedIntentIds'],
  deltaRisk: ['deltaRisk'],
  entryDecisionHash: ['entryDecisionHash'],
  bindingsAccountId: ['bindings', 'accountId'],
  bindingsAuthorityGenerationHash: ['bindings', 'authorityGenerationHash'],
  bindingsQualificationRunId: ['bindings', 'qualificationRunId'],
  bindingsStrategyDecisionHash: ['bindings', 'strategyDecisionHash'],
  bindingsPolicyHash: ['bindings', 'policyHash'],
  riskPolicySchemaVersion: ['riskPolicy', 'schemaVersion'],
  strategySchemaVersion: ['strategyDecision', 'schemaVersion'],
  strategyPolicySchemaVersion: ['strategyDecision', 'policy', 'schemaVersion'],
  strategyFeatureFlags: ['strategyDecision', 'featureFlags'],
  strategyFeatureFlagXenonTripleRisk: ['strategyDecision', 'featureFlags', 'xenonTripleRisk'],
  strategyFeatureFlagXenonObservedRanking: ['strategyDecision', 'featureFlags', 'xenonObservedRanking'],
  strategyPhase: ['strategyDecision', 'phase'],
  strategyExitPolicy: ['strategyDecision', 'exitPolicy'],
  strategySelectedSymbols: ['strategyDecision', 'selectedSymbols'],
  strategyFirstSelectedSymbol: ['strategyDecision', 'selectedSymbols', '0'],
  strategyObservationHash: ['strategyDecision', 'evidence', 'batchPlan', 'observationHash'],
  strategyBatchId: ['strategyDecision', 'evidence', 'batchPlan', 'batchId'],
  strategyObservationObservedAt: ['strategyDecision', 'evidence', 'observation', 'observedAt'],
  strategyObservationProtocolVersion: ['strategyDecision', 'evidence', 'observation', 'protocol', 'schemaVersion'],
  strategyObservationEquityPolicyHash: ['strategyDecision', 'evidence', 'observation', 'protocol', 'equityPolicyHash'],
  strategyObservationXenonFilledSymbols: ['strategyDecision', 'evidence', 'observation', 'xenonFilledSymbols'],
  strategyObservationXenonHistory: ['strategyDecision', 'evidence', 'observation', 'xenonHistory'],
  strategyObservationAccount: ['strategyDecision', 'evidence', 'observation', 'portfolio', 'brokerState', 'account'],
  strategyObservationAccountSchemaVersion: [
    'strategyDecision',
    'evidence',
    'observation',
    'portfolio',
    'brokerState',
    'account',
    'schemaVersion',
  ],
  strategyObservationAccountId: [
    'strategyDecision',
    'evidence',
    'observation',
    'portfolio',
    'brokerState',
    'account',
    'accountId',
  ],
  strategyObservationAccountObservedAt: [
    'strategyDecision',
    'evidence',
    'observation',
    'portfolio',
    'brokerState',
    'account',
    'observedAt',
  ],
  strategyObservationAccountCryptoFeeTier: [
    'strategyDecision',
    'evidence',
    'observation',
    'portfolio',
    'brokerState',
    'account',
    'cryptoFeeTier',
  ],
} as const satisfies Record<string, JsonbPathSegments>

export const DecisionDeltaRiskPaths = {
  intentId: ['evaluation', 'decision', 'intentId'],
  outcome: ['evaluation', 'decision', 'outcome'],
  referencePriceMicros: ['facts', 'state', 'referencePriceMicros'],
} as const satisfies Record<string, JsonbPathSegments>

/** Canonical JSONB paths inside `autonomous_cycle_paper_closures.document` and `autonomous_cycle_paper_close_replans.document`. */
export const ClosureDocumentPaths = {
  document: ['document'],
  createdAt: ['createdAt'],
  expiresAt: ['expiresAt'],
  entryDecisionHash: ['entryDecisionHash'],
  contentHash: ['document', 'contentHash'],
  schemaVersion: ['document', 'schemaVersion'],
  orderedIntentIds: ['document', 'orderedIntentIds'],
  submissionCutoffAt: ['document', 'submissionCutoffAt'],
  commitDeadlineAt: ['document', 'strategyDecision', 'commitDeadlineAt'],
  strategyProtocolMaximumQuoteAgeMs: ['document', 'strategyDecision', 'evidence', 'protocol', 'maximumQuoteAgeMs'],
  strategyDecisionHash: ['document', 'bindings', 'strategyDecisionHash'],
  firstDeltaRiskDecisionId: ['document', 'deltaRisk', '0', 'evaluation', 'decision', 'decisionId'],
  firstDeltaRiskDecisionExpiresAt: ['document', 'deltaRisk', '0', 'evaluation', 'decision', 'expiresAt'],
  maximumInputAgeMs: ['document', 'plannerInput', 'maximumInputAgeMs'],
  protectionClose: ['document', 'plannerInput', 'protectionClose'],
  protectionCloseProofId: ['document', 'plannerInput', 'protectionClose', 'proofId'],
  protectionCloseCheckedAt: ['document', 'plannerInput', 'protectionClose', 'checkedAt'],
  strategySchemaVersion: ['document', 'strategyDecision', 'schemaVersion'],
  strategyExitReason: ['document', 'strategyDecision', 'reason'],
} as const satisfies Record<string, JsonbPathSegments>

/** Canonical JSONB paths inside `intraday_candidate_observations.payload`. */
export const ObservationPayloadPaths = {
  schemaVersion: ['schemaVersion'],
  authorityGenerationHash: ['authorityGenerationHash'],
  observedAt: ['observedAt'],
  portfolioPurpose: ['portfolio', 'purpose'],
  manifest: ['manifest'],
  manifestRangeStartAt: ['manifest', 'rangeStartAt'],
  manifestRangeEndAt: ['manifest', 'rangeEndAt'],
  manifestObservedAt: ['manifest', 'observedAt'],
  manifestSnapshotId: ['manifest', 'snapshotId'],
  manifestCandidateSymbols: ['manifest', 'candidateSymbols'],
  manifestCandidateExclusions: ['manifest', 'candidateExclusions'],
} as const satisfies Record<string, JsonbPathSegments>

/** Canonical JSONB paths inside `jev_batch_plans.payload`. */
export const InferenceWorkPayloadPaths = {
  schemaVersion: ['schemaVersion'],
  observedAt: ['observedAt'],
  expiresAt: ['expiresAt'],
  snapshotId: ['snapshotId'],
  candidates: ['candidates'],
} as const satisfies Record<string, JsonbPathSegments>

/** Canonical JSONB paths inside `intents.protection`. */
export const ProtectionJsonbPaths = {
  tag: ['_tag'],
  entryDecisionHash: ['entryDecisionHash'],
  stopPriceMicros: ['stopPriceMicros'],
  stopLimitPriceMicros: ['stopLimitPriceMicros'],
  profitLimitPriceMicros: ['profitLimitPriceMicros'],
} as const satisfies Record<string, JsonbPathSegments>

/** Canonical JSONB paths inside `broker_fee_accounting.{data,read_evidence}` and `broker_fee_accruals.data`. */
export const FeeDataJsonbPaths = {
  observedAt: ['observedAt'],
  readEvidenceObservedAt: ['readEvidence', 'observedAt'],
  coinDebitSymbol: ['coinDebit', 'symbol'],
  coinDebitQuantityAtoms: ['coinDebit', 'quantityAtoms'],
} as const satisfies Record<string, JsonbPathSegments>
