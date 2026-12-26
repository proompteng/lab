import { createHash } from 'node:crypto'
import { createReadStream, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { Result, Schema } from 'effect'
import { sha256 as evidenceHash } from '@/src/hash'
import { ResearchRunSchema, validResearchCostRate } from '@/src/research-inference/contract'
import { strictParseOptions } from '@/src/schemas'

import { jevInstructions } from '@/src/jev/instructions'
import { retainedJevProtocolV44Document } from '@/src/jev/protocol'
import {
  maximumOpenCodeInputBytes,
  openCodeConfigurationHash,
  openCodeModel,
  openCodeVersion,
} from '@/src/opencode/configuration'
import { decodeRegisteredJevExecutionDecisionDocument } from '@/src/shadow-decision-contract'
import { auditTarget, calibrationInventoryDevelopmentCutoffDate, labelProjection, summarize } from './ablation'
import { scoreChartPairSession } from './chart-pair-score'
import { type ChartPair, chartPairStudy } from './chart-pairs'
import { lintRequest } from './jaggedness'

type AllocationFiles = { rate: string; evidence: string }

function readAllocation({ rate, evidence }: AllocationFiles) {
  const basis = Schema.decodeUnknownSync(
    ResearchRunSchema.fields.costBasis,
    strictParseOptions,
  )(JSON.parse(readFileSync(rate, 'utf8')))
  if (basis === null || !validResearchCostRate(basis)) throw new Error('Invalid capacity rate')
  const source = readFileSync(evidence)
  if (source.length === 0 || evidenceHash(source) !== basis.sourceEvidenceHash)
    throw new Error('Capacity source evidence mismatch')
  return basis
}

export const nativeEditor = (files?: AllocationFiles) => ({
  baseline: jevInstructions,
  editor: {
    policy: {
      harness: 'opencode',
      harnessVersion: openCodeVersion,
      model: openCodeModel,
      configurationHash: Result.getOrThrow(openCodeConfigurationHash),
      maximumModelCalls: 1,
      maximumInputBytes: maximumOpenCodeInputBytes,
      temperature: 0.6,
      max_tokens: 4096,
    },
    costBasis: files === undefined ? null : readAllocation(files),
  },
})

export async function run(mode: string, path: string, sha256: string) {
  if (mode !== 'chart-pairs' && mode !== 'audit' && mode !== 'lint' && mode !== 'project')
    throw new Error('Expected audit, project, lint or chart-pairs')
  const input = createReadStream(path)
  const hash = createHash('sha256')
  input.on('data', (chunk) => hash.update(chunk))
  const seen = new Set<string>()
  const rows: Array<ReturnType<typeof auditTarget>['rows'][number] | ReturnType<typeof labelProjection>> = []
  const stages: ReturnType<typeof auditTarget>['stages'] = []
  let unavailable = 0
  let projectCharts: ReturnType<typeof chartPairStudy> | undefined
  const pairs: ChartPair[] = []
  let records = 0
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    const data: unknown = JSON.parse(line)
    records++
    if (mode === 'chart-pairs') {
      if (projectCharts === undefined) projectCharts = chartPairStudy(data)
      else pairs.push(...projectCharts(data))
      continue
    }
    if (mode === 'lint') {
      const issues = lintRequest(data)
      if (issues.length > 0) throw new Error('Request ' + records + ': ' + issues.join(', '))
      continue
    }
    if (mode === 'project') {
      const row = labelProjection(data)
      if (seen.has(row.proposalId)) throw new Error('Repeated projected proposal')
      seen.add(row.proposalId)
      rows.push(row)
      continue
    }
    const verified = decodeRegisteredJevExecutionDecisionDocument(data, retainedJevProtocolV44Document)
    if (Result.isFailure(verified)) throw new Error('Cannot reproduce sealed decision ' + records)
    const { strategyDecision, contentHash, bindings } = verified.success
    if (
      strategyDecision?.schemaVersion !== 'bayn.jev-entry-target.v7' ||
      strategyDecision.sessionDate >= calibrationInventoryDevelopmentCutoffDate ||
      seen.has(bindings.cycleId)
    )
      throw new Error('Expected distinct development entry cycles only')
    seen.add(bindings.cycleId)
    const audit = auditTarget(strategyDecision, contentHash)
    rows.push(...audit.rows)
    stages.push(...audit.stages)
    unavailable += audit.unavailable
  }
  if (records === 0 || hash.digest('hex') !== sha256) throw new Error('Empty input or SHA-256 mismatch')
  if (mode === 'chart-pairs') {
    if (pairs.length === 0) throw new Error('No v59 chart pairs in study export')
    return { schemaVersion: 'bayn.jev-chart-pairs.v1', sha256, grantsLiveCapitalAuthority: false, pairs }
  }
  if (mode === 'lint') return { requests: records, sha256 }
  if (mode === 'project')
    return {
      schemaVersion: 'bayn.jev-obstruction-projection.v1',
      sha256,
      summary: summarize(rows),
      sessions: Object.fromEntries(
        [...new Set(rows.map((r) => r.session))]
          .sort()
          .map((day) => [day, summarize(rows.filter((r) => r.session === day))]),
      ),
      rows,
    }
  return {
    schemaVersion: 'bayn.jev-obstruction-audit.v1',
    sha256,
    decisions: records,
    unavailable,
    stages: ['chart', 'entry'].map((kind) => {
      const calls = stages.filter((s) => s.kind === kind)
      const issues = calls.flatMap((s) => s.issues)
      return {
        kind,
        requests: calls.length,
        inputTokens: calls.reduce((sum, s) => sum + s.tokens, 0),
        flags: Object.fromEntries([...new Set(issues)].map((code) => [code, issues.filter((v) => v === code).length])),
      }
    }),
    summary: summarize(rows),
    rows,
  }
}

async function readNdjsonPinned(path: string, expectedSha256: string, allowEmpty: boolean): Promise<unknown[]> {
  const input = createReadStream(path)
  const hash = createHash('sha256')
  input.on('data', (chunk) => hash.update(chunk))
  const rows: unknown[] = []
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    rows.push(JSON.parse(line))
  }
  const actualSha256 = hash.digest('hex')
  if (actualSha256 !== expectedSha256) throw new Error('Empty input or SHA-256 mismatch')
  if (!allowEmpty && rows.length === 0) throw new Error('Empty input or SHA-256 mismatch')
  return rows
}

export async function runScoreChartPairs(input: {
  readonly batchesPath: string
  readonly batchesSha256: string
  readonly receiptsPath: string
  readonly receiptsSha256: string
  readonly barsPath: string
  readonly barsSha256: string
}) {
  const batchRows = await readNdjsonPinned(input.batchesPath, input.batchesSha256, false)
  const receiptRows = await readNdjsonPinned(input.receiptsPath, input.receiptsSha256, true)
  const barRows = await readNdjsonPinned(input.barsPath, input.barsSha256, true)
  const [header, ...batches] = batchRows
  const report = scoreChartPairSession({
    header,
    batches,
    receipts: receiptRows,
    bars: barRows,
  })
  return {
    schemaVersion: 'bayn.jev-chart-pair-score.v1' as const,
    inputs: {
      batchesSha256: input.batchesSha256,
      receiptsSha256: input.receiptsSha256,
      barsSha256: input.barsSha256,
    },
    ...report,
  }
}

if (import.meta.main) {
  const [mode, ...rest] = process.argv.slice(2)
  if (mode === 'editor') {
    const [input, digest, extra] = rest
    if (input === undefined) console.log(JSON.stringify(nativeEditor()))
    else if (digest !== undefined && extra === undefined)
      console.log(JSON.stringify(nativeEditor({ rate: input, evidence: digest })))
    else throw new Error('Usage: cli editor [<rate.json> <source-evidence>]')
  } else if (mode === 'score-chart-pairs') {
    const [batchesPath, batchesSha256, receiptsPath, receiptsSha256, barsPath, barsSha256, output, ...extra] = rest
    if (
      batchesPath === undefined ||
      batchesSha256 === undefined ||
      receiptsPath === undefined ||
      receiptsSha256 === undefined ||
      barsPath === undefined ||
      barsSha256 === undefined ||
      output === undefined ||
      extra.length > 0
    )
      throw new Error(
        'Usage: cli score-chart-pairs <batches.ndjson> <batches-sha256> <receipts.ndjson> <receipts-sha256> <bars.ndjson> <bars-sha256> <new-output.json>',
      )
    const report = await runScoreChartPairs({
      batchesPath,
      batchesSha256,
      receiptsPath,
      receiptsSha256,
      barsPath,
      barsSha256,
    })
    writeFileSync(output, JSON.stringify(report) + '\n', { flag: 'wx', mode: 0o600 })
  } else {
    const [input, digest, output, ...extra] = rest
    if (mode === undefined || input === undefined || digest === undefined || output === undefined || extra.length > 0)
      throw new Error(
        'Usage: cli editor [<rate.json> <source-evidence>] | (audit|project|lint|chart-pairs) <input.ndjson> <sha256> <new-output.json> | score-chart-pairs <batches.ndjson> <batches-sha256> <receipts.ndjson> <receipts-sha256> <bars.ndjson> <bars-sha256> <new-output.json>',
      )
    writeFileSync(output, JSON.stringify(await run(mode, input, digest)) + '\n', { flag: 'wx', mode: 0o600 })
  }
}
