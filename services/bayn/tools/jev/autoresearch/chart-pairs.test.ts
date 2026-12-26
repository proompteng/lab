import { describe, expect, test } from 'bun:test'
import { rejects } from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Result } from 'effect'
import { CycleState } from '@/src/cycle/model'
import { canonicalHashV1Result, sha256 } from '@/src/hash'
import { JevBatchPlanVersion, JevCandidatePlanStatus } from '@/src/jev/batch'
import { candidateJevProtocolV59Identity } from '@/src/jev/protocol'
import { makeJevTradingSignalBatch } from '@/src/jev/trading-signals'
import { makeRollingObservation } from '@/src/jev/v59-shadow-context.test-support'
import { chartPairStudy } from './chart-pairs'
import { run } from './cli'

const fixture = () => {
  const { observation, payload, observedAt } = makeRollingObservation({ minute: 91 })
  const expiresAt = new Date(Date.parse(observedAt) + 10_000).toISOString()
  const plan = Result.getOrThrow(
    makeJevTradingSignalBatch({ observation: payload, expiresAt, planVersion: JevBatchPlanVersion.V8 }),
  )
  const accountId = observation.portfolio.brokerState.account.accountId
  const cycle = {
    cycleId: plan.cycleId,
    protocolHash: candidateJevProtocolV59Identity.protocolHash,
    state: CycleState.Completed,
    decisionHash: null,
  }
  const header = {
    schemaVersion: 'bayn.jev-study-session.v1',
    accountBindingHash: Result.getOrThrow(
      canonicalHashV1Result({ schemaVersion: 'bayn.jev-study-account.v1', accountId }),
    ),
    sessionDate: observation.snapshot.manifest.sessionDate,
    asOf: expiresAt,
    cycles: [cycle],
  }
  const batch = {
    batchId: plan.batchId,
    cycleId: plan.cycleId,
    observationHash: plan.observationHash,
    observation: payload,
    plan,
    result: null,
    purpose: observation.portfolio.purpose,
  }
  return { header, batch, cycle, accountId }
}

describe('offline Jev chart pairs', () => {
  test('replays a native batch into both wire orders without leaking the account or depending on answers', async () => {
    const { header, batch, accountId } = fixture()
    const dir = mkdtempSync(join(tmpdir(), 'bayn-chart-pairs-'))
    try {
      const path = join(dir, 'batches.ndjson')
      const input = [header, batch].map((value) => JSON.stringify(value)).join('\n') + '\n'
      writeFileSync(path, input, { mode: 0o600 })
      const output = await run('chart-pairs', path, sha256(input))
      if (output.pairs === undefined) throw new Error('Expected prepared chart pairs')
      expect(output.grantsLiveCapitalAuthority).toBe(false)
      expect(output.pairs.length).toBeGreaterThan(0)
      expect(output.pairs.map((p) => p.requestId)).toEqual(
        batch.plan.candidates
          .filter((c) => c.status === JevCandidatePlanStatus.Requested)
          .map((c) => c.request.requestId),
      )
      expect(JSON.stringify(output)).not.toContain(accountId)
      for (const pair of output.pairs) {
        expect(pair.forward.wireOrderHash).not.toBe(pair.reversed.wireOrderHash)
        expect(pair.forward.wireBody).not.toBe(pair.reversed.wireBody)
        expect(pair.diagnostics.controlRequestHash).not.toBe(pair.diagnostics.shadowRequestHash)
      }
      expect(chartPairStudy(header)({ ...batch, result: { label: 'unavailable at decision time' } })).toEqual(
        output.pairs,
      )
      await rejects(run('chart-pairs', path, sha256('changed')), /SHA-256 mismatch/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  test('rejects duplicates, tampered evidence and misbound scopes including a parameter hash used as a cycle identity', () => {
    const { header, batch, cycle } = fixture()
    expect(() => chartPairStudy({ ...header, cycles: [cycle, cycle] })).toThrow('Duplicate cycle')
    const study = chartPairStudy(header)
    study(batch)
    expect(() => study(batch)).toThrow('Duplicate chart study batch')
    expect(() => chartPairStudy(header)({ ...batch, plan: { ...batch.plan, cycleId: 'f'.repeat(64) } })).toThrow(
      'Cannot reproduce',
    )
    for (const override of [
      { accountBindingHash: 'e'.repeat(64) },
      { asOf: '2001-01-01T00:00:00.000Z' },
      { cycles: [{ ...cycle, protocolHash: batch.plan.protocolHash }] },
    ]) {
      expect(() => chartPairStudy({ ...header, ...override })(batch)).toThrow('Invalid chart study scope')
    }
  })
})
