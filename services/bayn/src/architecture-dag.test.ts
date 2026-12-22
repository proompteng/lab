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
})
