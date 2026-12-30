import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

const srcRoot = resolve(import.meta.dir)
const transpiler = new Bun.Transpiler({ loader: 'ts' })

const isNonTestSourceFile = (name: string): boolean =>
  name.endsWith('.ts') &&
  !name.endsWith('.test.ts') &&
  !name.endsWith('.test-support.ts') &&
  !name.endsWith('.fixture.ts')

const collectSourceFiles = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      collectSourceFiles(full, out)
    } else if (isNonTestSourceFile(entry.name)) {
      out.push(full)
    }
  }
  return out
}

const resolveRelativeImport = (fromFile: string, specifier: string): string | null => {
  if (!specifier.startsWith('.')) return null
  let candidate = resolve(dirname(fromFile), specifier)
  if (candidate.endsWith('.js')) candidate = `${candidate.slice(0, -3)}.ts`
  if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  if (existsSync(`${candidate}.ts`)) return `${candidate}.ts`
  const indexFile = join(candidate, 'index.ts')
  if (existsSync(indexFile)) return indexFile
  return null
}

const buildValueImportGraph = (files: readonly string[]): ReadonlyMap<string, ReadonlySet<string>> => {
  const fileSet = new Set(files)
  const graph = new Map<string, Set<string>>()
  for (const file of files) {
    const code = readFileSync(file, 'utf8')
    const imports = transpiler.scanImports(code)
    const targets = new Set<string>()
    for (const imp of imports) {
      if (imp.kind !== 'import-statement' && imp.kind !== 'dynamic-import') continue
      const target = resolveRelativeImport(file, imp.path)
      if (target !== null && fileSet.has(target)) targets.add(target)
    }
    graph.set(file, targets)
  }
  return graph
}

const findValueImportCycles = (files: readonly string[]): readonly (readonly string[])[] => {
  const graph = buildValueImportGraph(files)
  let nextIndex = 0
  const indices = new Map<string, number>()
  const lowlink = new Map<string, number>()
  const stack: string[] = []
  const onStack = new Set<string>()
  const cycles: string[][] = []

  const strongConnect = (node: string): void => {
    indices.set(node, nextIndex)
    lowlink.set(node, nextIndex)
    nextIndex += 1
    stack.push(node)
    onStack.add(node)

    for (const neighbor of graph.get(node) ?? []) {
      if (!indices.has(neighbor)) {
        strongConnect(neighbor)
        lowlink.set(node, Math.min(lowlink.get(node) ?? 0, lowlink.get(neighbor) ?? 0))
      } else if (onStack.has(neighbor)) {
        lowlink.set(node, Math.min(lowlink.get(node) ?? 0, indices.get(neighbor) ?? 0))
      }
    }

    if (lowlink.get(node) === indices.get(node)) {
      const scc: string[] = []
      while (true) {
        const member = stack.pop()
        if (member === undefined) break
        onStack.delete(member)
        scc.push(member)
        if (member === node) break
      }
      const single = scc[0]
      if (scc.length > 1 || (scc.length === 1 && single !== undefined && graph.get(single)?.has(single) === true)) {
        cycles.push(scc.map((file) => relative(srcRoot, file)).sort())
      }
    }
  }

  for (const file of files) {
    if (!indices.has(file)) strongConnect(file)
  }

  return cycles
}

const extractAllImportSpecifiers = (source: string): readonly string[] => {
  const specifiers: string[] = []
  const pattern = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g
  for (const match of source.matchAll(pattern)) {
    const spec = match[1]
    if (spec !== undefined) specifiers.push(spec)
  }
  return specifiers
}

describe('architecture DAG and layering invariants', () => {
  const allSrcFiles = collectSourceFiles(srcRoot).sort()
  const productionSrcFiles = allSrcFiles.filter((file) => {
    const rel = relative(srcRoot, file)
    return !rel.startsWith('testing/') && rel !== 'test-fixtures.ts'
  })

  test('src/db/ has zero runtime value-import circular dependency cycles', () => {
    const dbFiles = allSrcFiles.filter((file) => relative(srcRoot, file).startsWith('db/'))
    expect(dbFiles.length).toBeGreaterThan(0)
    expect(findValueImportCycles(dbFiles)).toEqual([])
  })

  test('src/jev/ has zero runtime value-import circular dependency cycles', () => {
    const jevFiles = allSrcFiles.filter((file) => relative(srcRoot, file).startsWith('jev/'))
    expect(jevFiles.length).toBeGreaterThan(0)
    expect(findValueImportCycles(jevFiles)).toEqual([])
  })

  test('entire src/ non-test module graph has zero runtime value-import circular dependency cycles', () => {
    expect(allSrcFiles.length).toBeGreaterThan(0)
    expect(findValueImportCycles(allSrcFiles)).toEqual([])
  })

  test('src/stats/ has no upward imports from system-assessment, db, observe-composition, or restate', () => {
    const statsFiles = allSrcFiles.filter((file) => relative(srcRoot, file).startsWith('stats/'))
    expect(statsFiles.length).toBeGreaterThan(0)
    const forbiddenPrefixes = ['system-assessment/', 'db/', 'observe-composition/', 'restate/']
    const violations: string[] = []

    for (const file of statsFiles) {
      const specs = extractAllImportSpecifiers(readFileSync(file, 'utf8'))
      for (const spec of specs) {
        const target = resolveRelativeImport(file, spec)
        if (target === null) continue
        const relTarget = relative(srcRoot, target)
        if (forbiddenPrefixes.some((prefix) => relTarget.startsWith(prefix))) {
          violations.push(`${relative(srcRoot, file)} -> ${relTarget}`)
        }
      }
    }

    expect(violations).toEqual([])
  })

  test('pure domain/cache modules extracted from src/db/ remain 0-SQL and free of src/db/ imports', () => {
    const pureModules = [
      'reconciliation/cache.ts',
      'reconciliation/accounting-rows.ts',
      'execution/store-decisions.ts',
      'execution/store-rows.ts',
    ]
    const violations: string[] = []

    for (const relPath of pureModules) {
      const fullPath = join(srcRoot, relPath)
      expect(existsSync(fullPath)).toBe(true)
      const specs = extractAllImportSpecifiers(readFileSync(fullPath, 'utf8'))
      for (const spec of specs) {
        if (spec === '@effect/sql-pg' || spec.startsWith('effect/sql')) {
          violations.push(`${relPath} -> ${spec}`)
          continue
        }
        const target = resolveRelativeImport(fullPath, spec)
        if (target !== null && relative(srcRoot, target).startsWith('db/')) {
          violations.push(`${relPath} -> ${relative(srcRoot, target)}`)
        }
      }
    }

    expect(violations).toEqual([])
  })

  test('non-test src/ has zero .localeCompare( calls outside compare.ts (use compareCodePoint)', () => {
    const violations: string[] = []
    for (const file of allSrcFiles) {
      const rel = relative(srcRoot, file)
      if (rel === 'compare.ts') continue
      const source = readFileSync(file, 'utf8')
      if (/\.localeCompare\s*\(/.test(source)) violations.push(rel)
    }
    expect(violations).toEqual([])
  })

  test('non-test src/ has zero Bun runtime imports or globals (Node V8 parity)', () => {
    const violations: string[] = []
    for (const file of productionSrcFiles) {
      const rel = relative(srcRoot, file)
      const source = readFileSync(file, 'utf8')
      const imports = transpiler.scanImports(source)
      if (imports.some((imp) => imp.path.startsWith('bun:') || imp.path === 'bun')) {
        violations.push(`${rel}: bun:* import`)
      }
      if (/\bBun\./.test(source)) {
        violations.push(`${rel}: Bun.* global`)
      }
    }
    expect(violations).toEqual([])
  })

  test('non-test src/ has zero sql.unsafe or sql.literal calls', () => {
    const violations: string[] = []
    for (const file of allSrcFiles) {
      const source = readFileSync(file, 'utf8')
      if (/\bsql\.(?:unsafe|literal)\s*\(/.test(source)) {
        violations.push(relative(srcRoot, file))
      }
    }
    expect(violations).toEqual([])
  })

  test('non-test src/ has zero unbounded Effect concurrency', () => {
    const violations: string[] = []
    for (const file of allSrcFiles) {
      const source = readFileSync(file, 'utf8')
      if (/concurrency\s*:\s*['"]unbounded['"]/.test(source)) {
        violations.push(relative(srcRoot, file))
      }
    }
    expect(violations).toEqual([])
  })

  test('Alpaca wire enums are quarantined inside src/broker/alpaca/', () => {
    const wireEnums = new Set(['OrderSide', 'OrderType', 'OrderStatus', 'TimeInForce', 'AccountStatus'])
    const importPattern = /import\s+(?!type\b)\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]/g
    const violations: string[] = []

    for (const file of allSrcFiles) {
      const rel = relative(srcRoot, file)
      if (rel.startsWith('broker/alpaca/')) continue
      const source = readFileSync(file, 'utf8')
      for (const match of source.matchAll(importPattern)) {
        const specifiers = match[1]
        const modulePath = match[2]
        if (specifiers === undefined || modulePath === undefined) continue
        const target = resolveRelativeImport(file, modulePath)
        if (target === null || relative(srcRoot, target) !== 'broker/alpaca/model.ts') continue
        for (const rawItem of specifiers.split(',')) {
          const item = rawItem.trim()
          if (item.length === 0 || item.startsWith('type ')) continue
          const importedName = item.split(/\s+as\s+/)[0]?.trim()
          if (importedName !== undefined && wireEnums.has(importedName)) {
            violations.push(`${rel} imports wire enum ${importedName}`)
          }
        }
      }
    }

    expect(violations).toEqual([])
  })

  test('non-test src/ only uses WeakMap/WeakSet in documented memoization/freeze-cache allowlist', () => {
    const allowedWeakCacheFiles = new Set([
      'db/broker-fees.ts',
      'db/cash-settlements.ts',
      'db/fee-accruals.ts',
      'db/intent-bindings.ts',
      'db/jev-evaluation-read.ts',
      'hash.ts',
      'immutable-evidence.ts',
      'jev/chart-evidence.ts',
      'jev/chart-questions.ts',
      // Per-store bounded cache of completed-minute history/window snapshots and gap backoff.
      // Postgres advisory-locked claimRequest remains the durable cooldown and 12-call authority.
      'jev/exit-consultation.ts',
      'jev/intraday-alpha-filter.ts',
      'jev/intraday-regime-policy.ts',
      'jev/probability-calibration.ts',
      'jev/risk-parity-sizing.ts',
      // Only complete frozen fill projections and their exact prior/current split.
      // Order, position and fee checks run again for every reentry decision.
      'jev/session-reentry-policy.ts',
      'jev/short-liquidity-gate.ts',
      'jev/trade-anchored-entry.ts',
      'jev/trading-signals.ts',
      'jev/v59-xenon-candidate-request.ts',
      'market-data/intraday/verification.ts',
      'observe-composition/intraday-market-data.ts',
      'reconciliation/algebra.ts',
      'reconciliation/broker-model.ts',
      'reconciliation/broker-normalization.ts',
    ])

    const actual = new Set<string>()
    for (const file of productionSrcFiles) {
      const source = readFileSync(file, 'utf8')
      if (/\bnew\s+Weak(?:Map|Set)\b/.test(source)) {
        actual.add(relative(srcRoot, file))
      }
    }

    const unexpected = [...actual].filter((rel) => !allowedWeakCacheFiles.has(rel)).sort()
    const stale = [...allowedWeakCacheFiles].filter((rel) => !actual.has(rel)).sort()
    expect({ unexpected, stale }).toEqual({ unexpected: [], stale: [] })
  })

  test('retired src/simulation-reconciliation/ directory stays deleted', () => {
    expect(existsSync(join(srcRoot, 'simulation-reconciliation'))).toBe(false)
  })

  test('retired counterfactual shadow modules stay deleted', () => {
    const retiredShadowPaths = [
      'forward-performance/xenon-parity-shadow.ts',
      'forward-performance/prospective-shadow-challenger.ts',
      'forward-performance/v53-ct50-shadow.ts',
      'compounding/shadow-advisor.ts',
      'compounding/scorecard-bridge.ts',
      'jev/rolling-xenon-cost-shadow.ts',
      'jev/v59-shadow-context.ts',
      'jev/v59-rolling-opportunity-gate.ts',
      'jev/exit-economics.ts',
      'jev/opening-admission.ts',
      'intraday-replay/registered-checkout.ts',
      '../tools/jev/rolling-xenon.ts',
      '../tools/reports/scorecard/opening-observe.ts',
    ]
    for (const relPath of retiredShadowPaths) {
      expect(existsSync(join(srcRoot, relPath))).toBe(false)
    }
  })
})
