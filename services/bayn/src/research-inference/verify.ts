import { Result, Schema } from 'effect'

import { sha256 } from '../hash'
import { strictParseOptions } from '../schemas'
import { makeResearchStreamDecoder, verifyOpenCodeEvidence } from './client'
import {
  hashResearch,
  maximumResearchStreamBytes,
  parseResearchOutput,
  ResearchError,
  ResearchReceiptSchema,
  researchRequest,
  researchServingIdentity,
  sealResearchReceipt,
  type RetainedResearchRun,
} from './contract'

export const verifyResearchReceipt = (run: RetainedResearchRun, input: unknown) =>
  Result.gen(function* () {
    const receipt = yield* Schema.decodeUnknownResult(
      ResearchReceiptSchema,
      strictParseOptions,
    )(input).pipe(Result.mapError((cause) => new ResearchError({ message: 'Research receipt is malformed', cause })))
    const {
      receiptHash,
      costPicoUsd: _cost,
      schemaVersion: _version,
      qualification: _qualification,
      ...material
    } = receipt
    const expected = yield* sealResearchReceipt(run, material)
    if (
      receipt.costPicoUsd !== expected.costPicoUsd ||
      receipt.responseHash !==
        (receipt.responseBase64 === '' ? null : sha256(Buffer.from(receipt.responseBase64, 'base64'))) ||
      receiptHash !== expected.receiptHash ||
      receipt.runId !== (yield* hashResearch(run)) ||
      receipt.requestHash !== (yield* hashResearch(researchRequest(run))) ||
      receipt.completedAtMs < receipt.startedAtMs
    )
      return yield* Result.fail(
        new ResearchError({ message: 'Research receipt differs from its immutable run or cost basis' }),
      )
    if (
      receipt.outcome === 'COMPLETE' &&
      (receipt.httpStatus !== 200 ||
        (yield* hashResearch(receipt.servingIdentity)) !== (yield* hashResearch(researchServingIdentity(run.policy))) ||
        receipt.firstTokenAtMs === null ||
        receipt.firstTokenAtMs < receipt.startedAtMs ||
        receipt.firstTokenAtMs > receipt.completedAtMs ||
        receipt.startedAtMs < Date.parse(run.featureCutoff) ||
        receipt.completedAtMs >= Date.parse(run.deadlineAt) ||
        receipt.usage === null ||
        receipt.usage.total_tokens !== receipt.usage.prompt_tokens + receipt.usage.completion_tokens)
    )
      return yield* Result.fail(
        new ResearchError({ message: 'Complete research receipt lacks valid timing, serving or usage evidence' }),
      )
    if (Buffer.from(receipt.responseBase64, 'base64').length > maximumResearchStreamBytes)
      return yield* Result.fail(new ResearchError({ message: 'Research response bytes exceed the serving bound' }))
    if (receipt.outcome === 'COMPLETE') {
      yield* verifyOpenCodeEvidence(run, receipt.harnessEvidence, receipt.startedAtMs)
      if (
        'harness' in run.policy &&
        (receipt.workerSourceRevision === null ||
          receipt.harnessEvidence === undefined ||
          receipt.harnessEvidence.firstTokenAtMs !== receipt.firstTokenAtMs)
      )
        return yield* Result.fail(
          new ResearchError({ message: 'OpenCode receipt lacks worker source or matching provider timing evidence' }),
        )
      const stream = makeResearchStreamDecoder(run)
      yield* stream.push(Buffer.from(receipt.responseBase64, 'base64'), receipt.startedAtMs)
      yield* stream.complete()
      if (
        JSON.stringify(stream.snapshot().usage) !== JSON.stringify(receipt.usage) ||
        stream.snapshot().responseText !== receipt.responseText ||
        stream.snapshot().serverRequestId !== receipt.serverRequestId
      )
        return yield* Result.fail(
          new ResearchError({ message: 'Research stream differs from retained usage or output' }),
        )
    }
    if (
      receipt.outcome === 'COMPLETE' &&
      JSON.stringify(receipt.instructions) !== JSON.stringify(yield* parseResearchOutput(run, receipt.responseText))
    )
      return yield* Result.fail(
        new ResearchError({ message: 'Research receipt instructions differ from its retained response' }),
      )
    return receipt
  })
