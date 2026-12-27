import { Glob } from 'bun'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const baynRoot = resolve(import.meta.dir, '..')
const srcRoot = resolve(baynRoot, 'src')

const EFFECT_COHORT_PACKAGES = ['effect', '@effect/platform-node', '@effect/sql-pg', '@effect/sql-clickhouse'] as const

const EXACT_SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

export const verifyEffectCohortVersions = (dependencies: Record<string, string>): string[] => {
  const errors: string[] = []
  const versions = new Set<string>()
  for (const pkg of EFFECT_COHORT_PACKAGES) {
    const version = dependencies[pkg]
    if (version === undefined) {
      errors.push(`missing required Effect cohort dependency: ${pkg}`)
      continue
    }
    if (!EXACT_SEMVER.test(version)) {
      errors.push(`${pkg} must pin an exact version without floating range (got ${version})`)
      continue
    }
    versions.add(version)
  }
  if (versions.size > 1) {
    errors.push(`Effect cohort versions must match exactly (found: ${[...versions].sort().join(', ')})`)
  }
  return errors
}

describe('Bayn executable package and strategy invariants', () => {
  test('pins the exact Effect 4 stable cohort to one shared version', () => {
    const pkg = JSON.parse(readFileSync(resolve(baynRoot, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
    }
    expect(verifyEffectCohortVersions(pkg.dependencies ?? {})).toEqual([])
  })

  test('rejects floating ranges or mismatched Effect cohort versions', () => {
    expect(
      verifyEffectCohortVersions({
        effect: '^4.1.4',
        '@effect/platform-node': '4.1.4',
        '@effect/sql-pg': '4.1.4',
        '@effect/sql-clickhouse': '4.1.5',
      }),
    ).toEqual([
      'effect must pin an exact version without floating range (got ^4.1.4)',
      'Effect cohort versions must match exactly (found: 4.1.4, 4.1.5)',
    ])
  })

  test('keeps strategy definitions in TypeScript with zero JSON strategy files', () => {
    const jsonStrategies = [...new Glob('**/*.json').scanSync(resolve(srcRoot, 'strategy'))].sort()
    expect(jsonStrategies).toEqual([])
  })

  test('uses NodeRuntime.runMain in every command entrypoint', () => {
    const entrypoints = [...new Glob('*-command.ts').scanSync(srcRoot), 'index.ts', 'verify-build-contract.ts'].sort()
    expect(entrypoints.length).toBeGreaterThan(0)
    for (const rel of entrypoints) {
      const content = readFileSync(resolve(srcRoot, rel), 'utf8')
      expect(content, `${rel} must use NodeRuntime.runMain`).toContain('NodeRuntime.runMain')
    }
  })
})
