import { Result } from 'effect'

import { Authority } from '../../execution/contracts'

import type { CycleDecisionDocument } from '../../shadow-decision-contract'
import type { AutonomousCycle } from '../model'
import { validateDecisionFailure, type CycleRecoveryFailure } from './recovery-model'

export const validateDecisionBinding = (
  cycle: AutonomousCycle,
  document: CycleDecisionDocument,
): Result.Result<void, CycleRecoveryFailure> => {
  const facts = {
    expectedAccountId: cycle.identity.accountId,
    actualAccountId: document.bindings.accountId,
    expectedCycleId: cycle.identity.cycleId,
    actualCycleId: document.bindings.cycleId,
    expectedQualificationRunId: cycle.identity.qualificationRunId,
    actualQualificationRunId: document.mode === Authority.Execution ? document.bindings.qualificationRunId : undefined,
    expectedCycleStateVersion: cycle.stateVersion,
    actualDocumentCreatedAt: document.createdAt,
    expectedDecisionHash: cycle.bindings.decisionHash,
    actualDecisionHash: document.contentHash,
    expectedSnapshotId: cycle.bindings.snapshotId,
    actualSnapshotId: document.bindings.snapshotId,
    expectedStrategyName: cycle.identity.strategyName,
    actualStrategyName: document.bindings.strategyName,
    expectedStrategyProtocolHash: cycle.identity.strategyProtocolHash,
    actualStrategyProtocolHash: document.bindings.strategyProtocolHash,
    expectedSubmissionCutoffAt: cycle.window.submissionCutoffAt,
    actualSubmissionCutoffAt: document.submissionCutoffAt,
    minimumCycleCreatedAt: cycle.createdAt,
    minimumSubmissionOpenAt: cycle.window.submissionOpenAt,
    maximumCycleUpdatedAt: cycle.updatedAt,
  }
  return cycle.bindings.decisionHash !== document.contentHash ||
    cycle.bindings.snapshotId !== document.bindings.snapshotId ||
    cycle.identity.cycleId !== document.bindings.cycleId ||
    (document.mode === Authority.Execution &&
      document.bindings.qualificationRunId !== cycle.identity.qualificationRunId) ||
    cycle.identity.strategyName !== document.bindings.strategyName ||
    cycle.identity.strategyProtocolHash !== document.bindings.strategyProtocolHash ||
    cycle.identity.accountId !== document.bindings.accountId ||
    cycle.window.submissionCutoffAt !== document.submissionCutoffAt ||
    document.createdAt < cycle.createdAt ||
    document.createdAt < cycle.window.submissionOpenAt ||
    document.createdAt > cycle.updatedAt
    ? Result.fail(
        validateDecisionFailure({
          reason: 'decision-binding',
          message: 'durable shadow decision does not match the active cycle binding',
          facts,
        }),
      )
    : Result.succeed(undefined)
}
