import { describe, expect, it } from 'vitest'

import {
  assertJournalSafePayload,
  checkpointRefSchema,
  computeCanonicalInputDigest,
  deriveApprovalId,
  deriveCheckpointRefId,
  deriveManagedOperationId,
  deriveRunInputCheckpointRefId,
  JournalPrivacyViolationError,
  managedReconcileResolutionSchema,
  managedRunInputSchema,
  MAX_JOURNAL_STRING_BYTES,
  modelLogicalStepId,
  toolLogicalStepId,
} from './contracts'

const RUN_UID = '075d9eab-4230-42d1-80f6-6761f0768d50'
const OTHER_UID = '11111111-2222-4333-8444-555555555555'
const SPEC_HASH = 'a'.repeat(64)
const VALID_SHA256 = 'b'.repeat(64)

const makeInputRef = (kind: 'run_input' | 'model_response' = 'run_input') => ({
  version: 1 as const,
  refId: deriveRunInputCheckpointRefId(RUN_UID, SPEC_HASH),
  kind,
  sha256: VALID_SHA256,
  bytes: 128,
  contentType: 'application/json' as const,
  verifiedReadback: true as const,
})

describe('managed durable execution contracts', () => {
  it('derives deterministic replay identities from AgentRun UID and logical step IDs', () => {
    const modelStep1 = modelLogicalStepId(1)
    const modelStep2 = modelLogicalStepId(2)
    const toolStep10 = toolLogicalStepId(1, 0)
    const toolStep11 = toolLogicalStepId(1, 1)

    expect(modelStep1).toBe('step-0001-model')
    expect(toolStep10).toBe('step-0001-tool-000')

    const op1 = deriveManagedOperationId(RUN_UID, modelStep1)
    const op1Retry = deriveManagedOperationId(RUN_UID, modelStep1)
    const op2 = deriveManagedOperationId(RUN_UID, modelStep2)
    const otherRunOp1 = deriveManagedOperationId(OTHER_UID, modelStep1)
    const toolOp0 = deriveManagedOperationId(RUN_UID, toolStep10)
    const toolOp1 = deriveManagedOperationId(RUN_UID, toolStep11)

    expect(op1).toBe(op1Retry)
    expect(op1).toMatch(/^op_[a-f0-9]{32}$/)
    expect(new Set([op1, op2, otherRunOp1, toolOp0, toolOp1]).size).toBe(5)

    const refA = deriveCheckpointRefId(RUN_UID, toolOp0, 'tool_request')
    const refB = deriveCheckpointRefId(RUN_UID, toolOp0, 'tool_result')
    expect(refA).toMatch(/^chk_[a-f0-9]{32}$/)
    expect(refA).not.toBe(refB)

    const digestA = computeCanonicalInputDigest({ b: 2, a: { y: true, x: [1, 2], z: undefined } })
    const digestB = computeCanonicalInputDigest({ a: { x: [1, 2], y: true }, b: 2 })
    const digestC = computeCanonicalInputDigest({ a: { x: [1, 3], y: true }, b: 2 })
    expect(digestA).toBe(digestB)
    expect(digestA).not.toBe(digestC)

    const approvalA = deriveApprovalId(RUN_UID, toolOp0, digestA)
    const approvalARetry = deriveApprovalId(RUN_UID, toolOp0, digestB)
    const approvalC = deriveApprovalId(RUN_UID, toolOp0, digestC)
    expect(approvalA).toBe(approvalARetry)
    expect(approvalA).toMatch(/^apr_[a-f0-9]{32}$/)
    expect(approvalA).not.toBe(approvalC)
  })

  it('validates strict run inputs, opaque checkpoint refs, and reconciliation schemas', () => {
    const validInput = {
      namespace: 'agents',
      name: 'managed-run-1',
      uid: RUN_UID,
      workspaceUid: 'pvc-uid-1',
      attemptGeneration: 1,
      provider: 'codex',
      specHash: SPEC_HASH,
      initialInputRef: makeInputRef('run_input'),
      limits: {
        maxSteps: 8,
        maxToolCalls: 16,
        approvalTimeoutMs: 60_000,
        reconciliationWaitMs: 0,
      },
    }
    expect(managedRunInputSchema.safeParse(validInput).success).toBe(true)

    // Extra prompt/secret fields and wrong initialInputRef kind are rejected strictly.
    expect(managedRunInputSchema.safeParse({ ...validInput, prompt: 'must not enter restate' }).success).toBe(false)
    expect(
      managedRunInputSchema.safeParse({ ...validInput, initialInputRef: makeInputRef('model_response') }).success,
    ).toBe(false)
    expect(managedRunInputSchema.safeParse({ ...validInput, attemptGeneration: 0 }).success).toBe(false)
    expect(checkpointRefSchema.safeParse({ ...makeInputRef(), url: 's3://agents-artifacts/secret' }).success).toBe(
      false,
    )

    // Reconciliation resolution requires strictly advancing generation and tool_result ref when adopting.
    const toolOp = deriveManagedOperationId(RUN_UID, toolLogicalStepId(1, 0))
    const baseResolution = {
      operationId: toolOp,
      inputDigest: VALID_SHA256,
      attemptGeneration: 2,
      action: 'adopt_verified_result' as const,
      nextAttemptGeneration: 3,
      actorRef: 'operator:alice',
      authorizationReceiptId: '22222222-3333-4444-8555-666666666666',
      decidedAt: '2026-12-13T22:00:00Z',
    }
    expect(managedReconcileResolutionSchema.safeParse(baseResolution).success).toBe(false)
    expect(
      managedReconcileResolutionSchema.safeParse({
        ...baseResolution,
        nextAttemptGeneration: 2,
        resultRef: { ...makeInputRef(), kind: 'tool_result' as const },
      }).success,
    ).toBe(false)
    expect(
      managedReconcileResolutionSchema.safeParse({
        ...baseResolution,
        resultRef: { ...makeInputRef(), kind: 'tool_result' as const },
      }).success,
    ).toBe(true)
  })

  it('enforces the Restate journal privacy guard against prompts, secrets, JWTs, URLs, and oversized strings', () => {
    const cleanPayload = {
      status: 'completed',
      operationId: deriveManagedOperationId(RUN_UID, modelLogicalStepId(1)),
      responseRef: makeInputRef('model_response'),
      attemptGeneration: 1,
    }
    expect(assertJournalSafePayload(cleanPayload)).toEqual(cleanPayload)

    const forbiddenPayloads: unknown[] = [
      { prompt: 'secret task' },
      { nested: { systemPrompt: 'hidden instructions' } },
      { nested: [{ text: 'model reply text' }] },
      { reasoning: { summary: 'chain of thought' } },
      { arguments: { sql: 'select 1' } },
      { headers: { authorization: 'Bearer abcdefgh12345678' } },
      { token: 'opaque-token' },
      { jwt: 'x' },
      { url: 's3://bucket/key' },
      { key: 'agentruns/agents/run/uid/file.json' },
      { note: 'Bearer supersecrettoken12345' },
      { note: 'eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.c2lnbmF0dXJlMTIzNDU2' },
      { note: 'AWS4-HMAC-SHA256 Credential=AKIA1234567890ABCDEF' },
      { note: '-----BEGIN PRIVATE KEY-----' },
      { note: 'sk-live-secret-key-12345' },
      { note: 's3://agents-artifacts/agentruns/run-1/result.json' },
      { note: 'https://internal.example/api' },
      { note: 'x'.repeat(MAX_JOURNAL_STRING_BYTES + 1) },
    ]

    for (const candidate of forbiddenPayloads) {
      expect(() => assertJournalSafePayload(candidate)).toThrow(JournalPrivacyViolationError)
    }
  })
})
