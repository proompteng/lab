import { Glob } from 'bun'
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { repoRoot } from '../shared/cli'
import {
  findClickhouseMutationSql,
  findProcessSignalHandlers,
  findRunPromiseCatch,
  findTryCatchWrappingYield,
  findTypedJsonAssertions,
  scanBaynProductionInvariants,
  scanBaynSourceText,
} from './contract-invariants'

describe('Bayn AST contract invariants', () => {
  it('has zero AST violations across Bayn production TypeScript sources', () => {
    expect(scanBaynProductionInvariants(repoRoot)).toEqual([])
  }, 30_000)

  it('uses NodeRuntime.runMain for every Bayn command entrypoint', () => {
    const srcRoot = resolve(repoRoot, 'services/bayn/src')
    const entrypoints = [...new Glob('*-command.ts').scanSync(srcRoot), 'index.ts', 'verify-build-contract.ts'].sort()
    expect(entrypoints.length).toBeGreaterThan(0)

    for (const rel of entrypoints) {
      const content = readFileSync(resolve(srcRoot, rel), 'utf8')
      expect(content, `${rel} must use NodeRuntime.runMain`).toContain('NodeRuntime.runMain')
      expect(findRunPromiseCatch(rel, content)).toEqual([])
      expect(findProcessSignalHandlers(rel, content)).toEqual([])
    }
  })

  it('catches synthetic violations of each Bayn AST invariant', () => {
    expect(
      findTryCatchWrappingYield(
        'synthetic.ts',
        'const f = Effect.gen(function* () { try { yield* Effect.void } catch (e) {} })',
      ),
    ).toEqual([1])
    expect(
      findTryCatchWrappingYield(
        'synthetic-ok.ts',
        'const f = () => { try { const g = function* () { yield 1 }; return g } catch { return null } }',
      ),
    ).toEqual([])
    expect(findTypedJsonAssertions('synthetic.ts', 'const row = await res.json<Row>()')).toEqual([1])
    expect(findProcessSignalHandlers('synthetic.ts', "process.on('SIGTERM', () => {})")).toEqual([1])
    expect(findRunPromiseCatch('synthetic.ts', 'Effect.runPromise(prog).catch(() => {})')).toEqual([1])
    expect(
      findClickhouseMutationSql(
        'synthetic.ts',
        "import { ClickhouseClient } from '@effect/sql-clickhouse'\nconst q = 'CREATE TABLE signal.foo (id Int64)'",
      ),
    ).toEqual([2])
  })

  it('catches whitespace-separated syntax through the single-pass scanner prefilter', () => {
    expect(
      scanBaynSourceText('spaced.ts', 'const f = Effect.gen(function* () { try { yield * Effect.void } catch {} })'),
    ).toEqual(['spaced.ts:1 wraps yield* inside JS try/catch'])
    expect(scanBaynSourceText('spaced.ts', 'const row = await res .json <Row>()')).toEqual([
      'spaced.ts:1 uses unvalidated .json<T>() type assertion',
    ])
    expect(scanBaynSourceText('spaced.ts', "process .on('SIGTERM', () => {})")).toEqual([
      'spaced.ts:1 registers a raw process signal handler',
    ])
    expect(scanBaynSourceText('spaced.ts', 'Effect .runPromise(prog) .catch(() => {})')).toEqual([
      'spaced.ts:1 calls Effect.runPromise(...).catch(...)',
    ])
  })
})
