import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'

import {
  buildCompleteShardPatterns,
  buildKernelSpecs,
  discoverStaticTestNames,
  EXPECTED_KERNEL_TOOLCHAIN,
  EXPECTED_LEAN_CONFORMANCE_FILES,
  localPostgresTestUrl,
  NANODA_CONFIG,
  parseJunitXml,
  parseKernelConcurrency,
  partitionConformanceFiles,
  runBoundedPool,
  runIsolatedFormalTypeScriptChecks,
  runLeanFormalValidation,
  verifyJunitReport,
} from './lean-orchestrator'

const serviceRoot = resolve(import.meta.dir, '../..')
const repoRoot = resolve(serviceRoot, '../..')

const writeExecutable = (dir: string, name: string, body: string) => {
  writeFileSync(join(dir, name), `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`, { mode: 0o755 })
}

const createMockFormalProject = (
  base: string,
  options: {
    readonly toolchain?: string
    readonly modelConformanceBody?: string
    readonly exportConformanceBody?: string
  } = {},
) => {
  const formalDir = join(base, 'formal')
  const conformanceDir = join(formalDir, 'conformance')
  mkdirSync(conformanceDir, { recursive: true })
  writeFileSync(join(formalDir, 'lean-toolchain'), `${options.toolchain ?? EXPECTED_KERNEL_TOOLCHAIN}\n`)
  writeFileSync(join(formalDir, 'Bayn.lean'), 'def ok : Nat := 1\n')
  writeFileSync(join(formalDir, 'Export.lean'), 'def main : IO Unit := pure ()\n')
  for (const file of EXPECTED_LEAN_CONFORMANCE_FILES) {
    const body =
      file === 'export.test.ts'
        ? (options.exportConformanceBody ??
          `import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
test('export scope exists before export conformance runs', () => {
  const scope = JSON.parse(readFileSync(join(import.meta.dir, '../.lake/bayn-proof-scope.json'), 'utf8'))
  expect(scope.modules).toEqual(['Bayn'])
})
`)
        : (options.modelConformanceBody ??
          `import { expect, test } from 'bun:test'
test('${file} receives BAYN_FORMAL_EXECUTABLE', () => {
  expect(process.env['BAYN_FORMAL_EXECUTABLE']).toEndWith('/build/bin/bayn-model')
})
`)
    writeFileSync(join(conformanceDir, file), body)
  }
  return formalDir
}

describe('Bayn Lean formal orchestrator', () => {
  test('partitions real formal conformance tests into model-only and post-export groups without dropping suites', () => {
    const partition = partitionConformanceFiles(join(serviceRoot, 'formal'))
    const modelNames = partition.modelOnly.map((path) => path.split('/').at(-1))
    const exportNames = partition.postExport.map((path) => path.split('/').at(-1))
    expect(modelNames).toEqual([
      'compounding.test.ts',
      'economics.test.ts',
      'lean.test.ts',
      'reconciliation.test.ts',
      'reliability.test.ts',
      'safety.test.ts',
      'sequential-confidence.test.ts',
    ])
    expect(exportNames).toEqual(['export.test.ts'])
    expect([...modelNames, ...exportNames].sort((a, b) => String(a).localeCompare(String(b)))).toEqual(
      [...EXPECTED_LEAN_CONFORMANCE_FILES].sort((a, b) => a.localeCompare(b)),
    )
  })

  test('routes newly added or export-referencing conformance suites safely to post-export', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bayn-partition-'))
    try {
      const formalDir = createMockFormalProject(dir)
      writeFileSync(
        join(formalDir, 'conformance', 'future-suite.test.ts'),
        "import { test } from 'bun:test'\ntest('new suite', () => {})\n",
      )
      writeFileSync(
        join(formalDir, 'conformance', 'safety.test.ts'),
        "import { test } from 'bun:test'\n// references bayn-proof-scope\ntest('safety', () => {})\n",
      )
      const partition = partitionConformanceFiles(formalDir)
      const postExportNames = partition.postExport.map((path) => path.split('/').at(-1))
      expect(postExportNames).toEqual(['export.test.ts', 'future-suite.test.ts', 'safety.test.ts'])
      expect(partition.modelOnly.map((path) => path.split('/').at(-1))).not.toContain('safety.test.ts')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('validates kernel concurrency bounds and constructs exact Lean 4.35.0 sandbox commands', () => {
    expect(parseKernelConcurrency(undefined)).toBe(3)
    expect(parseKernelConcurrency('2')).toBe(2)
    expect(parseKernelConcurrency('6')).toBe(6)
    expect(() => parseKernelConcurrency('0')).toThrow()
    expect(() => parseKernelConcurrency('7')).toThrow()
    expect(() => parseKernelConcurrency('abc')).toThrow()

    const specs = buildKernelSpecs('/opt/lean', '/tmp/proofs.ndjson', '/tmp/nanoda.json')
    expect(specs.map((spec) => spec.name)).toEqual([
      'con-leche',
      'lean4lean',
      'con-ron',
      'Lean default + axiom check',
      'leanchecker-paranoid',
      'nanoda_bin',
    ])
    expect(specs[3]?.cmd).toEqual(['/opt/lean/bin/lake', 'check', '--from-export', '/tmp/proofs.ndjson'])
    for (const spec of specs) {
      if (spec.name === 'Lean default + axiom check') continue
      expect(spec.cmd[0]).toBe('bwrap')
      expect(spec.cmd).toContain('--clearenv')
      expect(spec.cmd).toContain('--unshare-all')
      expect(spec.cmd).toContain('--die-with-parent')
      expect(spec.cmd).toContain('--new-session')
      expect(spec.cmd).toContain('/tmp/bayn.ndjson')
      expect(spec.cmd).toContain('/tmp/nanoda.json')
    }
    expect(NANODA_CONFIG).toEqual({
      use_stdin: false,
      export_file_path: '/tmp/bayn.ndjson',
      permitted_axioms: ['propext', 'Classical.choice', 'Quot.sound'],
      unpermitted_axiom_hard_error: false,
      num_threads: 4,
      nat_extension: true,
      string_extension: true,
    })
  })

  test('bounded dynamic pool overlaps heavy checkers without wave-barrier stalls and respects peak concurrency', async () => {
    let active = 0
    let maxActive = 0
    // Mirrors asymmetric Lean kernel profile where Wave 1's lean4lean and Wave 2's con-leche dominate.
    const jobs = [
      { name: 'con-leche', ms: 160 },
      { name: 'lean4lean', ms: 160 },
      { name: 'con-ron', ms: 60 },
      { name: 'lake', ms: 30 },
      { name: 'leanchecker-paranoid', ms: 30 },
      { name: 'nanoda_bin', ms: 30 },
    ]
    const started = performance.now()
    const results = await runBoundedPool(jobs, 3, async (job) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await Bun.sleep(job.ms)
      active -= 1
      return job.name
    })
    const poolMs = performance.now() - started

    // Compare against the rigid 3+3 wave barrier from check-kernels.sh: max(30,30,160) + max(30,160,60) = 320ms.
    const barrierStarted = performance.now()
    await Promise.all([Bun.sleep(30), Bun.sleep(30), Bun.sleep(160)])
    await Promise.all([Bun.sleep(30), Bun.sleep(160), Bun.sleep(60)])
    const barrierMs = performance.now() - barrierStarted

    expect(results).toEqual(jobs.map((job) => job.name))
    expect(maxActive).toBe(3)
    expect(poolMs).toBeLessThan(barrierMs - 80)
  })

  test('full verify:formal overlaps model-only conformance with export, enforces every sandbox, and propagates every kernel rejection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bayn-lean-orchestrator-'))
    try {
      const binDir = join(dir, 'bin')
      const stateDir = join(dir, 'state')
      mkdirSync(binDir, { recursive: true })
      mkdirSync(stateDir, { recursive: true })

      const formalDir = createMockFormalProject(dir, {
        modelConformanceBody: `import { expect, test } from 'bun:test'
import { existsSync, writeFileSync } from 'node:fs'
test('model conformance runs concurrently with proof export', () => {
  expect(process.env['BAYN_FORMAL_EXECUTABLE']).toEndWith('/build/bin/bayn-model')
  if (existsSync(process.env['EXPORT_RUNNING_MARKER'] ?? '')) {
    writeFileSync(process.env['OVERLAP_OBSERVED_MARKER'] ?? '', 'overlapped')
  }
})
`,
      })

      writeExecutable(
        binDir,
        'lean',
        `if [[ "\${1:-}" == --version ]]; then echo 'Lean (version 4.35.0, x86_64-unknown-linux-gnu, commit deadbeef)'; exit 0; fi
if [[ "\${1:-}" == --print-prefix ]]; then echo "$MOCK_LEAN_PREFIX"; exit 0; fi
exit 2`,
      )
      writeExecutable(binDir, 'findmnt', 'echo "${MOCK_MOUNT_OPTS:-rw,ro,relatime}"')
      writeExecutable(binDir, 'git', 'if [[ "$1" == ls-files ]]; then printf "Bayn.lean\\0"; exit 0; fi; exit 2')
      writeExecutable(
        binDir,
        'lake',
        `if [[ "\${1:-}" == -q && "\${2:-}" == build ]]; then
  mkdir -p .lake/build/bin
  printf '#!/usr/bin/env bash\\nexit 0\\n' > .lake/build/bin/bayn-model
  chmod +x .lake/build/bin/bayn-model
  cat > .lake/build/bin/bayn-export <<'EXP'
#!/usr/bin/env bash
set -euo pipefail
touch "$EXPORT_RUNNING_MARKER"
sleep 0.25
printf '{"modules":["Bayn"],"declarations":[],"runtimeImplementations":[]}' > "$1"
rm -f "$EXPORT_RUNNING_MARKER"
echo '{"decl":"ok"}'
EXP
  chmod +x .lake/build/bin/bayn-export
  exit 0
fi
if [[ "\${1:-}" == env ]]; then
  shift
  exec "$@"
fi
if [[ "\${1:-}" == check && "\${2:-}" == --from-export ]]; then
  echo "lake $*" > "$RUN_DIR/lake"
  [[ "$REJECT_KERNEL" != "lake" ]]
  exit
fi
exit 2`,
      )
      writeExecutable(
        binDir,
        'bwrap',
        `export_bound=0
config_src=''
args=("$@")
for ((i = 0; i < \${#args[@]}; i++)); do
  if [[ "\${args[i]}" == --ro-bind && "\${args[i+2]:-}" == /tmp/bayn.ndjson ]]; then
    export_bound=1
  fi
  if [[ "\${args[i]}" == --ro-bind && "\${args[i+2]:-}" == /tmp/nanoda.json ]]; then
    config_src="\${args[i+1]}"
  fi
done
while [[ "$1" != -- ]]; do shift; done
shift
if [[ "$1" == bash ]]; then
  shift
  exec bash "$@"
fi
if [[ "$1" == */lake ]]; then
  exec "$@"
fi
[[ "$export_bound" -eq 1 ]] || exit 9
kernel="\${1##*/}"
if [[ "$kernel" == nanoda_bin ]]; then
  cp "$config_src" "$RUN_DIR/nanoda.json"
fi
echo "$kernel \${*:2}" > "$RUN_DIR/$kernel"
[[ "$REJECT_KERNEL" != "$kernel" ]]`,
      )

      const baseEnv = {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env['PATH'] ?? ''}`,
        MOCK_LEAN_PREFIX: dir,
        EXPORT_RUNNING_MARKER: join(stateDir, 'export-running'),
        OVERLAP_OBSERVED_MARKER: join(stateDir, 'overlap-observed'),
      }

      const expectedCommands: Record<string, string> = {
        lake: 'check --from-export',
        'leanchecker-paranoid': 'leanchecker-paranoid --silent --from-export /tmp/bayn.ndjson',
        lean4lean: 'lean4lean --import /tmp/bayn.ndjson',
        nanoda_bin: 'nanoda_bin /tmp/nanoda.json',
        'con-leche': 'con-leche /tmp/bayn.ndjson',
        'con-ron': 'con-ron /tmp/bayn.ndjson',
      }

      for (const reject of ['none', ...Object.keys(expectedCommands)]) {
        const runDir = join(stateDir, `run-${reject}`)
        mkdirSync(runDir, { recursive: true })
        rmSync(join(stateDir, 'overlap-observed'), { force: true })
        const code = await runLeanFormalValidation({
          formalDir,
          env: { ...baseEnv, RUN_DIR: runDir, REJECT_KERNEL: reject },
          kernelConcurrency: 3,
          conformanceParallel: 2,
        })
        expect(code, `reject=${reject}`).toBe(reject === 'none' ? 0 : 1)
        for (const [name, expected] of Object.entries(expectedCommands)) {
          const recorded = readFileSync(join(runDir, name), 'utf8').trim()
          if (name === 'lake') {
            expect(recorded.startsWith(`lake ${expected} `)).toBe(true)
          } else {
            expect(recorded).toBe(expected)
          }
        }
        expect(JSON.parse(readFileSync(join(runDir, 'nanoda.json'), 'utf8'))).toEqual(NANODA_CONFIG)
        expect(existsSync(join(formalDir, '.lake', 'bayn-proof-scope.json'))).toBe(true)
        // Temporary export NDJSON must live outside .lake so CI cache never retains it.
        const lakeEntries = readdirSync(join(formalDir, '.lake'))
        expect(lakeEntries.some((entry) => entry.startsWith('bayn-export'))).toBe(false)
        if (reject === 'none') {
          expect(existsSync(join(stateDir, 'overlap-observed'))).toBe(true)
        }
      }

      // Writable mount inside build sandbox must fail closed.
      const writableRunDir = join(stateDir, 'run-writable')
      mkdirSync(writableRunDir, { recursive: true })
      const writableCode = await runLeanFormalValidation({
        formalDir,
        env: { ...baseEnv, RUN_DIR: writableRunDir, REJECT_KERNEL: 'none', MOCK_MOUNT_OPTS: 'rw,relatime' },
      })
      expect(writableCode).not.toBe(0)

      // Toolchain upgrade without kernel re-audit must fail closed.
      writeFileSync(join(formalDir, 'lean-toolchain'), 'leanprover/lean4:v4.36.0\n')
      const upgradedCode = await runLeanFormalValidation({
        formalDir,
        env: { ...baseEnv, RUN_DIR: writableRunDir, REJECT_KERNEL: 'none' },
      })
      expect(upgradedCode).toBe(1)

      // Conformance test failure must fail closed even when all 6 kernels succeed.
      writeFileSync(join(formalDir, 'lean-toolchain'), `${EXPECTED_KERNEL_TOOLCHAIN}\n`)
      writeFileSync(
        join(formalDir, 'conformance', 'safety.test.ts'),
        "import { expect, test } from 'bun:test'\ntest('adversarial failure', () => { expect(1).toBe(2) })\n",
      )
      const conformanceFailCode = await runLeanFormalValidation({
        formalDir,
        env: { ...baseEnv, RUN_DIR: writableRunDir, REJECT_KERNEL: 'none' },
      })
      expect(conformanceFailCode).toBe(1)

      // Skipped conformance test must fail closed via JUnit verification.
      writeFileSync(
        join(formalDir, 'conformance', 'safety.test.ts'),
        "import { test } from 'bun:test'\ntest.skip('silently skipped', () => {})\n",
      )
      const skippedFailCode = await runLeanFormalValidation({
        formalDir,
        env: { ...baseEnv, RUN_DIR: writableRunDir, REJECT_KERNEL: 'none' },
      })
      expect(skippedFailCode).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  test('complement-regex PostgreSQL sharding covers 100% of static and future dynamic Lean conformance tests without overlap', () => {
    const entrySource = readFileSync(join(serviceRoot, 'src/db/entry-inference-postgres.integration.test.ts'), 'utf8')
    const pattern = 'conform to Lean'
    const matched = discoverStaticTestNames(entrySource, pattern)
    expect(matched).toEqual([
      'Box chart dispatch transactions conform to Lean at original deadlines and across durable state',
      'committed handoff transactions conform to Lean under replay, abandonment and contention',
    ])

    const shards = buildCompleteShardPatterns(pattern, matched)
    expect(shards).toHaveLength(2)

    const syntheticFullNames = [
      `committed sequential provider handoff > ${matched[0]}`,
      `committed sequential provider handoff > ${matched[1]}`,
      'committed sequential provider handoff > future dynamic test #3 must conform to Lean',
      'committed sequential provider handoff > unrelated postgres test',
    ]

    for (const fullName of syntheticFullNames) {
      const matchingShards = shards.filter((shard) => new RegExp(shard.pattern).test(fullName))
      const expectedMatches = new RegExp(pattern).test(fullName) ? 1 : 0
      expect(matchingShards, fullName).toHaveLength(expectedMatches)
    }

    const systemSource = readFileSync(join(serviceRoot, 'src/system-assessment/postgres.integration.test.ts'), 'utf8')
    const systemPattern =
      'operational registration preserves capital|submission evidence certifies|mutation admission rejects ambient transactions'
    const systemMatched = discoverStaticTestNames(systemSource, systemPattern)
    expect(systemMatched).toHaveLength(3)
    const systemShards = buildCompleteShardPatterns(systemPattern, systemMatched)
    expect(systemShards).toHaveLength(3)
    for (const candidate of [
      ...systemMatched.map((title) => `PostgreSQL prospective system qualification > ${title}`),
      'PostgreSQL prospective system qualification > future test where submission evidence certifies new invariant',
    ]) {
      expect(
        systemShards.filter((shard) => new RegExp(shard.pattern).test(candidate)),
        candidate,
      ).toHaveLength(1)
    }

    // Fallback to unsharded pattern when fewer than 2 static tests match.
    expect(buildCompleteShardPatterns(pattern, ['only one conform to Lean'])).toEqual([{ label: 'all', pattern }])
  })

  test('validates local PostgreSQL URLs and rejects skipped, failed, or empty JUnit reports', () => {
    expect(localPostgresTestUrl('postgresql://bayn:bayn@127.0.0.1:5432/bayn_formal_test').pathname).toBe(
      '/bayn_formal_test',
    )
    expect(() => localPostgresTestUrl(undefined)).toThrow()
    expect(() => localPostgresTestUrl('postgresql://bayn:bayn@prod.internal:5432/bayn_formal_test')).toThrow()
    expect(() => localPostgresTestUrl('postgresql://bayn:bayn@127.0.0.1:5432/bayn_prod')).toThrow()
    expect(() => localPostgresTestUrl('postgresql://bayn:bayn@127.0.0.1:5432/bayn_formal_test?host=evil')).toThrow()

    const dir = mkdtempSync(join(tmpdir(), 'bayn-junit-'))
    try {
      const okXml = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="2" assertions="10" failures="0" skipped="0" time="0.5">
  <testsuite name="a.test.ts" file="a.test.ts" tests="2" failures="0" skipped="0">
    <testcase name="one conform to Lean" classname="suite" />
    <testcase name="two unrelated" classname="suite" />
  </testsuite>
</testsuites>`
      const skippedXml = okXml
        .replace('skipped="0"', 'skipped="1"')
        .replace(
          '<testcase name="two unrelated" classname="suite" />',
          '<testcase name="two unrelated" classname="suite"><skipped /></testcase>',
        )
      const skippedMatchedXml = okXml
        .replace('skipped="0"', 'skipped="1"')
        .replace(
          '<testcase name="one conform to Lean" classname="suite" />',
          '<testcase name="one conform to Lean" classname="suite"><skipped /></testcase>',
        )
      const failedXml = okXml
        .replace('failures="0"', 'failures="1"')
        .replace(
          '<testcase name="two unrelated" classname="suite" />',
          '<testcase name="two unrelated" classname="suite"><failure /></testcase>',
        )

      expect(parseJunitXml(okXml)).toMatchObject({
        tests: 2,
        failures: 0,
        errors: 0,
        skipped: 0,
        executed: 2,
        suites: ['a.test.ts'],
      })

      const okPath = join(dir, 'ok.xml')
      const skipPath = join(dir, 'skip.xml')
      const skipMatchedPath = join(dir, 'skip-matched.xml')
      const failPath = join(dir, 'fail.xml')
      writeFileSync(okPath, okXml)
      writeFileSync(skipPath, skippedXml)
      writeFileSync(skipMatchedPath, skippedMatchedXml)
      writeFileSync(failPath, failedXml)

      expect(verifyJunitReport(okPath, { expectedFiles: ['a.test.ts'], minExecuted: 2, baseDir: dir }).executed).toBe(2)
      expect(() => verifyJunitReport(okPath, { expectedFiles: ['missing.test.ts'], baseDir: dir })).toThrow()
      expect(() => verifyJunitReport(skipPath, { baseDir: dir })).toThrow()
      expect(verifyJunitReport(skipPath, { baseDir: dir, filterPattern: 'conform to Lean' }).executed).toBe(1)
      expect(() => verifyJunitReport(skipMatchedPath, { baseDir: dir, filterPattern: 'conform to Lean' })).toThrow()
      expect(() => verifyJunitReport(failPath, { baseDir: dir })).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('runs isolated formal TypeScript checks concurrently and fails if any tool fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bayn-check-ts-'))
    try {
      const fakeService = join(dir, 'services', 'bayn')
      mkdirSync(join(fakeService, 'node_modules/@effect/tsgo/dist'), { recursive: true })
      mkdirSync(join(dir, 'node_modules/oxfmt/bin'), { recursive: true })
      mkdirSync(join(dir, 'node_modules/oxlint/bin'), { recursive: true })
      const fakeTsc = join(dir, 'fake-tsc')
      writeFileSync(fakeTsc, '#!/usr/bin/env bash\nexit "${FAIL_TSC:-0}"\n', { mode: 0o755 })
      writeFileSync(
        join(fakeService, 'node_modules/@effect/tsgo/dist/effect-tsgo.js'),
        `console.log(${JSON.stringify(fakeTsc)})\n`,
      )
      writeFileSync(join(dir, 'node_modules/oxfmt/bin/oxfmt'), 'process.exit(Number(process.env["FAIL_FMT"] ?? "0"))\n')
      writeFileSync(
        join(dir, 'node_modules/oxlint/bin/oxlint'),
        'process.exit(Number(process.env["FAIL_LINT"] ?? "0"))\n',
      )

      expect(await runIsolatedFormalTypeScriptChecks({ serviceDir: fakeService })).toBe(0)
      expect(await runIsolatedFormalTypeScriptChecks({ serviceDir: fakeService, env: { FAIL_TSC: '1' } })).toBe(1)
      expect(await runIsolatedFormalTypeScriptChecks({ serviceDir: fakeService, env: { FAIL_FMT: '1' } })).toBe(1)
      expect(await runIsolatedFormalTypeScriptChecks({ serviceDir: fakeService, env: { FAIL_LINT: '1' } })).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('repo root resolves cleanly', () => {
    expect(existsSync(join(repoRoot, '.github/workflows/bayn-formal.yml'))).toBe(true)
  })
})
