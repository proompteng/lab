import { expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { makeStrategyProtocolHashResult } from '../contracts'
import { canonicalHashV1Result, sha256 } from '../hash'
import { jevBatchQuestionSetHash } from './batch'
import { decideJevEntry, JevEntryTargetSchema } from './decision'
import { decodeEntryAblationPolicy, makeEntryAblationPolicy } from './entry-ablation-policy'
import { decodeEntryHandoff } from './entry-inference-evidence'
import { entryCompletionFixture, entryEvaluationRequestFixture } from './entry-inference.test-support'
import { nativeJevDecisionEvidence, nativeJevFixture } from './native.test-support'
import {
  decodeJevProtocol,
  defaultJevProtocolDocument as v50,
  jevBehaviorHash,
  jevDocumentsByVersion,
  retainedJevProtocolV49Document as v49,
} from './protocol'
import { shortNativeEntryFixture } from './short-entry.test-support'

const hash = (value: unknown) => Result.getOrThrow(canonicalHashV1Result(value))

test('v50 changes only the model and its versioned question binding', () => {
  expect(v50).toEqual({
    ...v49,
    schemaVersion: 'bayn.jev.protocol.v50',
    model: 'jev-1.16.0',
    entryQuestionPolicyHash: '836eb1573d05f48e004cf3efaa78d61e10d295e54b6e559170b9200811946fe4',
  })
  expect(v49.model).toBe('jev-1.14.0')
  for (const [protocol, other, protocolHash] of [
    [v49, v50, '25b8842766f47968a77b9780804f9510c7c7ff6d68fde885d990a862806897cd'],
    [v50, v49, '3d74ade257f5ee40ffbea5eabb2559542e103fa9c7c868e238dac7ff399bd62a'],
  ] as const) {
    expect(Result.getOrThrow(decodeJevProtocol(jevDocumentsByVersion[protocol.schemaVersion]))).toEqual(protocol)
    expect(
      Result.getOrThrow(
        makeStrategyProtocolHashResult({
          name: 'jev',
          behaviorHash: jevBehaviorHash,
          parameterHash: hash(protocol),
          parameterSchemaVersion: protocol.schemaVersion,
        }),
      ),
    ).toBe(protocolHash)
    expect(Result.isFailure(decodeJevProtocol({ ...protocol, model: other.model }))).toBe(true)
    expect(
      Result.isFailure(decodeJevProtocol({ ...protocol, entryQuestionPolicyHash: other.entryQuestionPolicyHash })),
    ).toBe(true)
    const ablation = makeEntryAblationPolicy(protocol)
    expect(Result.getOrThrow(decodeEntryAblationPolicy(ablation))).toEqual(ablation)
    expect(Result.isFailure(decodeEntryAblationPolicy({ ...ablation, sharedProtocol: other }))).toBe(true)
  }
})

test('chart, dependent judgment and batch replay bind the same model and reject a rehashed substitution', () => {
  for (const [protocol, other] of [
    [v49, v50],
    [v50, v49],
  ] as const) {
    const request = entryEvaluationRequestFixture('2026-12-18T15:30:32.000Z', 'AAPL', undefined, protocol)
    const completion = entryCompletionFixture(request)
    const { handoff } = completion
    const { disposition } = handoff
    if (disposition.status !== 'READY' || !('visual' in disposition) || completion.jev.status !== 'RECEIVED')
      throw new Error('Expected both stages')
    expect(disposition.visual.response.model).toBe(protocol.model)
    expect(disposition.jevRequest.model).toBe(protocol.model)
    expect(completion.jev.inference.response.model).toBe(protocol.model)
    const batch = Result.getOrThrow(jevBatchQuestionSetHash([{ symbol: request.symbol, request }]))
    if (protocol === v49) {
      expect(batch).toBe('a9c60a1046a106eeabeb5c4b786cdab4c7ee15ca82e24fa74bdea7d864b7fc9c')
      expect(hash(completion)).toBe('ad049b0fb1008f49e25d28301b3ac5dcda65943e77495450271d52f6f27b2014')
    } else {
      expect(batch).toBe('d1d349b21a97222a65af25f7f8c50f0f1e076c580251dd3daeba89184484d983')
    }
    const input = { ...request, input: request.request }
    expect(Result.isSuccess(decodeEntryHandoff(input, handoff))).toBe(true)
    const { handoffHash: _prior, ...material } = handoff
    const jevRequest = { ...disposition.jevRequest, model: other.model }
    const changed = { ...material, disposition: { ...disposition, jevRequest, jevRequestHash: hash(jevRequest) } }
    expect(Result.isFailure(decodeEntryHandoff(input, { ...changed, handoffHash: hash(changed) }))).toBe(true)
  }
})

// Captured with v49 active at 57f8e3f849, including both complete target documents.
test('retained v49 long and short decisions reproduce byte for byte', () => {
  const protocol = Result.getOrThrow(decodeJevProtocol(v49))
  const fixture = nativeJevFixture(undefined, undefined, undefined, protocol)
  const long = Result.getOrThrow(decideJevEntry(nativeJevDecisionEvidence(fixture)))
  const short = Result.getOrThrow(shortNativeEntryFixture(undefined, protocol)).decision
  const serialized = JSON.stringify({ protocol, long, short })
  expect(sha256(serialized)).toBe('1d0bd5df779c7774d98d261f687704d0297e1aa593cde7fea264d8865c37225b')
  for (const target of [long, short]) {
    expect(hash(Schema.decodeUnknownSync(JevEntryTargetSchema)(JSON.parse(JSON.stringify(target))))).toBe(hash(target))
  }
}, 15_000)
