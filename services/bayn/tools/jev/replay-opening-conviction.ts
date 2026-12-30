import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Result, Schema } from 'effect'
import { canonicalHashV1Result } from '../../src/hash'
import { JevInferenceSchema } from '../../src/jev/contract'
import { v59XenonJevPolicy, v59XenonJevPolicyHash } from '../../src/jev/v59-xenon-jev-questions'
import { Sha256Schema } from '../../src/schemas'
import { OpeningSessionSchema, prepareOpeningPair } from './opening-chart-study'
import { scoreOpeningConviction, summarizeOpeningConviction } from './opening-conviction'

const sent = Schema.Struct({ requestHash: Sha256Schema, request: Schema.Unknown })
const failed = Schema.Struct({ requestHash: Sha256Schema, error: Schema.NonEmptyString })

export function readOpeningArchive(archive: Buffer, expectedDigest: string) {
  const digest = createHash('sha256').update(archive).digest('hex')
  if (digest !== expectedDigest) throw new Error('Opening archive SHA-256 mismatch')
  const rows = (name: string) =>
    execFileSync('tar', ['-xOzf', '-', name], { input: archive, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' })
      .trim()
      .split('\n')
      .map((line): unknown => JSON.parse(line))
  const requests = new Set<string>()
  for (const row of rows('all-send')) {
    const { requestHash, request } = Schema.decodeUnknownSync(sent)(row)
    if (requests.has(requestHash) || Result.getOrThrow(canonicalHashV1Result(request)) !== requestHash)
      throw new Error('Invalid archived request ' + requestHash)
    requests.add(requestHash)
  }
  const responses = new Map<string, unknown>()
  const receipts: (typeof JevInferenceSchema.Type)[] = []
  const errors = new Map<string, string>()
  for (const row of rows('responses')) {
    const receipt = Schema.decodeUnknownSync(Schema.Union([JevInferenceSchema, failed]))(row)
    const { requestHash } = receipt
    if (!requests.has(requestHash) || responses.has(requestHash) || errors.has(requestHash))
      throw new Error('Unexpected receipt ' + requestHash)
    if ('error' in receipt) errors.set(requestHash, receipt.error)
    else {
      if (Result.getOrThrow(canonicalHashV1Result(receipt.response)) !== receipt.responseHash)
        throw new Error('Corrupt response ' + requestHash)
      responses.set(requestHash, receipt.response)
      receipts.push(receipt)
    }
  }
  const sample = []
  const exclusions = []
  let last = ''
  for (const row of rows('sessions')) {
    const session = Schema.decodeUnknownSync(OpeningSessionSchema)(row)
    const { sessionDate } = session
    if (sessionDate <= last) throw new Error('Sessions must be strictly chronological')
    last = sessionDate
    if (sessionDate === '2026-12-01') {
      exclusions.push({ sessionDate, reason: 'Missing AAPL quote' })
      continue
    }
    const isDiagnostic = sessionDate === '2026-12-21'
    const pairs = prepareOpeningPair(session).filter((pair) => !isDiagnostic || pair.order.symbol !== 'NFLX')
    const arms = ['control', 'candidate'] as const
    let invalid = false
    for (const pair of pairs)
      for (const arm of arms) {
        const { requestHash } = pair[arm]
        if (!requests.delete(requestHash))
          throw new Error(
            `Cannot reproduce ${sessionDate} ${pair.order.symbol} ${arm} request ${requestHash} with Node ${process.version} zlib ${process.versions.zlib}`,
          )
        const error = errors.get(requestHash)
        if (error !== undefined) {
          exclusions.push({ sessionDate, arm, symbol: pair.order.symbol, requestHash, reason: error })
          invalid = true
        } else if (!responses.has(requestHash)) throw new Error('Missing response ' + requestHash)
      }
    if (invalid) continue
    sample.push({ session, pairs, isDiagnostic })
  }
  if (
    requests.size > 0 ||
    responses.size + errors.size !== 102 ||
    sample.length !== 12 ||
    sample.filter((s) => s.isDiagnostic).length !== 1
  )
    throw new Error('Unexpected frozen opening sample')
  const paired: ReturnType<typeof scoreOpeningConviction>[] = []
  const diagnostic: ReturnType<typeof scoreOpeningConviction>[] = []
  for (const { session, pairs, isDiagnostic } of sample)
    for (const arm of ['control', 'candidate'] as const)
      (isDiagnostic ? diagnostic : paired).push(scoreOpeningConviction(session, pairs, arm, responses))
  const baseline = {
    digest,
    evidence: 'INSPECTED_ARCHIVE',
    comparison:
      'Hypothetical opening marks only. Broker funding, executable quotes, fills and short eligibility are unknown.',
    notMeasured: ['FRESH_HOLDOUT', 'OPENING_SPECIFIC_QUESTION', 'P2'],
    model: v59XenonJevPolicy.model,
    policyHash: v59XenonJevPolicyHash,
    validResponses: responses.size,
    exclusions,
    control: summarizeOpeningConviction(paired.filter((row) => row.arm === 'control')),
    candidate: summarizeOpeningConviction(paired.filter((row) => row.arm === 'candidate')),
    paired,
    diagnostic,
  }
  return { baseline, receipts, sample }
}

export const replayOpeningArchive = (archive: Buffer, expectedDigest: string) =>
  readOpeningArchive(archive, expectedDigest).baseline

if (import.meta.main) {
  const path = process.argv[2]
  if (path === undefined) throw new Error('Pass the frozen archive listed in tools/jev/opening-chart-study.sha256')
  const digest = readFileSync('tools/jev/opening-chart-study.sha256', 'utf8').split(' ')[0]!
  console.log(JSON.stringify(replayOpeningArchive(readFileSync(path), digest)))
}
