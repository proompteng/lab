import { createInternalSlot } from '../../internal-brand'
import type { CycleDecisionDocument } from '../../shadow-decision-contract'

export interface CycleStoreDecisionFailure {
  readonly failure: 'conflict' | 'invariant' | 'not-found'
  readonly message: string
}

export interface CycleDecisionStoreEvidence {
  readonly executionCompletionEvidenceMatches: boolean
  readonly executionGenerationIsSuperseded?: boolean
}

const decisionStoreEvidenceSlot = createInternalSlot<CycleDecisionStoreEvidence>('bayn.cycle.decisionStoreEvidence')

export const attachCycleDecisionStoreEvidence = (
  document: CycleDecisionDocument,
  evidence: CycleDecisionStoreEvidence,
): CycleDecisionDocument => {
  const attached = { ...document } satisfies CycleDecisionDocument
  decisionStoreEvidenceSlot.attach(attached, evidence)
  return Object.freeze(attached)
}

export const cycleDecisionStoreEvidence = (document: CycleDecisionDocument): CycleDecisionStoreEvidence | undefined =>
  decisionStoreEvidenceSlot.get(document)
