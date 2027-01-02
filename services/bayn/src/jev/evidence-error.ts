import { Data } from 'effect'

// Diagnostic-only categories; never persisted into evidence or used to authorize entry.
export enum JevAvailabilityReason {
  InvalidEvidence = 'INVALID_EVIDENCE',
  PolicyMismatch = 'POLICY_MISMATCH',
  OutsideValidityWindow = 'OUTSIDE_VALIDITY_WINDOW',
  IncompleteBatch = 'INCOMPLETE_BATCH',
  InferenceIncomplete = 'INFERENCE_INCOMPLETE',
  InferenceFailed = 'INFERENCE_FAILED',
  NoUsableCandidates = 'NO_USABLE_CANDIDATES',
  NotCommitted = 'NOT_COMMITTED',
}

export class JevEvidenceError extends Data.TaggedError('JevEvidenceError')<{
  readonly message: string
  readonly availabilityReason?: JevAvailabilityReason
}> {}

// Only a closed category is exposed: decoder messages may contain untrusted evidence.
export const jevAvailabilityMessage = (reason: JevAvailabilityReason) => `Jev batch unavailable: ${reason}`
