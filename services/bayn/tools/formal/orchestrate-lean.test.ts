import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'

import {
  buildCompleteShardPatterns,
  buildKernelSpecs,
  createPriorityPool,
  discoverStaticTestNames,
  EXPECTED_KERNEL_TOOLCHAIN,
  EXPECTED_LEAN_CONFORMANCE_FILES,
  localPostgresTestUrl,
  NANODA_CONFIG,
  parseKernelConcurrency,
  partitionConformanceFiles,
  runBoundedPool,
  runLeanFormalValidation,
  verifyJunitReport,
} from './orchestrate-lean'

const serviceRoot = resolve(import.meta.dir, '../..')

const writeExec = (dir: string, name: string, body: string) =>
  writeFileSync(join(dir, name), `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`, { mode: 0o755 })

const makeMockFormalDir = (base: string, modelBody?: string) => {
  const formalDir = join(base, 'formal')
  mkdirSync(join(formalDir, 'conformance'), { recursive: true })
  writeFileSync(join(formalDir, 'lean-toolchain'), `${EXPECTED_KERNEL_TOOLCHAIN}\n`)
  writeFileSync(join(formalDir, 'Bayn.lean'), 'def ok : Nat := 1\n')
  writeFileSync(join(formalDir, 'Export.lean'), 'def main : IO Unit := pure ()\n')
  for (const file of EXPECTED_LEAN_CONFORMANCE_FILES) {
    writeFileSync(
      join(formalDir, 'conformance', file),
      file === 'export.test.ts'
        ? `import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
test('scope exists before export suite', () => {
  expect(process.env['BAYN_TEST_POSTGRES_URL']).toBeUndefined()
  expect(process.env['POSTGRES_CONTAINER']).toBeUndefined()
  expect(JSON.parse(readFileSync(join(import.meta.dir, '../.lake/bayn-proof-scope.json'), 'utf8')).modules).toEqual(['Bayn'])
})\n`
        : (modelBody ??
            `import { expect, test } from 'bun:test'
test('${file}', () => { expect(process.env['BAYN_FORMAL_EXECUTABLE']).toEndWith('/build/bin/bayn-model') })\n`),
    )
  }
  return formalDir
}

describe('Bayn Lean formal orchestrator', () => {
  test('partitions conformance files safely and routes new or export-dependent suites to post-export', () => {
    const real = partitionConformanceFiles(join(serviceRoot, 'formal'))
    expect(real.modelOnly.map((p) => p.split('/').at(-1))).toEqual([
      'compounding.test.ts',
      'economics.test.ts',
      'lean.test.ts',
      'reconciliation.test.ts',
      'reliability.test.ts',
      'safety.test.ts',
      'sequential-confidence.test.ts',
    ])
    expect(real.postExport.map((p) => p.split('/').at(-1))).toEqual(['export.test.ts'])

    const dir = mkdtempSync(join(tmpdir(), 'bayn-part-'))
    try {
      const formalDir = makeMockFormalDir(dir)
      writeFileSync(
        join(formalDir, 'conformance/future.test.ts'),
        "import { test } from 'bun:test'\ntest('x', () => {})\n",
      )
      writeFileSync(
        join(formalDir, 'conformance/safety.test.ts'),
        "// uses bayn-proof-scope\nimport { test } from 'bun:test'\ntest('s', () => {})\n",
      )
      expect(partitionConformanceFiles(formalDir).postExport.map((p) => p.split('/').at(-1))).toEqual([
        'export.test.ts',
        'future.test.ts',
        'safety.test.ts',
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('orders the six sandboxed Lean 4.35.0 checkers LPT-first and backfills slot 4 under max-4 cap', async () => {
    expect(parseKernelConcurrency(undefined)).toBe(4)
    expect(parseKernelConcurrency('3')).toBe(3)
    expect(() => parseKernelConcurrency('0')).toThrow()
    expect(() => parseKernelConcurrency('7')).toThrow()

    const specs = buildKernelSpecs('/opt/lean', '/tmp/proofs.ndjson', '/tmp/nanoda.json')
    expect(specs.map((s) => s.name)).toEqual([
      'lean4lean',
      'Lean default + axiom check',
      'leanchecker-paranoid',
      'con-leche',
      'con-ron',
      'nanoda_bin',
    ])
    expect(specs[1]?.cmd).toEqual(['/opt/lean/bin/lake', 'check', '--from-export', '/tmp/proofs.ndjson'])
    for (const spec of specs) {
      if (spec.name === 'Lean default + axiom check') continue
      expect(spec.cmd[0]).toBe('bwrap')
      expect(spec.cmd).toContain('--clearenv')
      expect(spec.cmd).toContain('--unshare-all')
    }

    // Deterministic slot-4 backfill check: item 4 (con-leche) starts immediately when item 3
    // (export conformance) finishes while items 0..2 (the 3 heavy checkers) are still active.
    let active = 0
    let peak = 0
    const started: number[] = []
    const gates = Array.from({ length: 7 }, () => Promise.withResolvers<void>())
    const poolDone = runBoundedPool([0, 1, 2, 3, 4, 5, 6], 4, async (item) => {
      active += 1
      peak = Math.max(peak, active)
      started.push(item)
      await gates[item]?.promise
      active -= 1
      return item * 10
    })

    await Promise.resolve()
    expect(started).toEqual([0, 1, 2, 3])
    expect(active).toBe(4)

    gates[3]?.resolve()
    await new Promise((resolveTick) => setTimeout(resolveTick, 0))
    expect(started).toEqual([0, 1, 2, 3, 4])
    expect(active).toBe(4)

    gates[4]?.resolve()
    await new Promise((resolveTick) => setTimeout(resolveTick, 0))
    expect(started).toEqual([0, 1, 2, 3, 4, 5])
    expect(active).toBe(4)

    gates[2]?.resolve()
    await new Promise((resolveTick) => setTimeout(resolveTick, 0))
    expect(started).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(active).toBe(4)

    gates[0]?.resolve()
    gates[1]?.resolve()
    gates[5]?.resolve()
    gates[6]?.resolve()
    expect(await poolDone).toEqual([0, 10, 20, 30, 40, 50, 60])
    expect(peak).toBe(4)
  })

  test('verify:formal overlaps model conformance with export, isolates sandboxes, and fails closed on every rejection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bayn-orch-'))
    try {
      const binDir = join(dir, 'bin')
      const stateDir = join(dir, 'state')
      mkdirSync(binDir, { recursive: true })
      mkdirSync(stateDir, { recursive: true })
      const formalDir = makeMockFormalDir(
        dir,
        `import { expect, test } from 'bun:test'
import { existsSync, writeFileSync } from 'node:fs'
test('runs during export', async () => {
  expect(process.env['BAYN_FORMAL_EXECUTABLE']).toEndWith('/build/bin/bayn-model')
  expect(process.env['BAYN_TEST_POSTGRES_URL']).toBeUndefined()
  expect(process.env['POSTGRES_CONTAINER']).toBeUndefined()
  if (process.env['WAIT_FOR_OVERLAP'] !== '1') return
  const running = process.env['EXPORT_RUNNING'] ?? ''
  const done = process.env['EXPORT_DONE'] ?? ''
  const mark = process.env['OVERLAP_MARK'] ?? ''
  for (let i = 0; i < 200; i += 1) {
    if (existsSync(running)) {
      writeFileSync(mark, '1')
      return
    }
    if (existsSync(done)) return
    await Bun.sleep(15)
  }
})\n`,
      )
      writeExec(
        binDir,
        'lean',
        `[[ -z "\${BAYN_TEST_POSTGRES_URL:-}" && -z "\${POSTGRES_CONTAINER:-}" ]] || exit 11
[[ "\${1:-}" == --version ]] && { echo 'Lean (version 4.35.0, x86_64-unknown-linux-gnu, commit deadbeef)'; exit 0; }
[[ "\${1:-}" == --print-prefix ]] && { echo "${dir}"; exit 0; }
exit 2`,
      )
      writeExec(binDir, 'findmnt', 'echo "${MOCK_MOUNT_OPTS:-ro,relatime}"')
      writeExec(binDir, 'git', '[[ "$1" == ls-files ]] && { printf "Bayn.lean\\0"; exit 0; }; exit 2')
      writeExec(
        binDir,
        'lake',
        `[[ -z "\${BAYN_TEST_POSTGRES_URL:-}" && -z "\${POSTGRES_CONTAINER:-}" ]] || exit 12
if [[ "\${1:-}" == -q && "\${2:-}" == build ]]; then
  mkdir -p .lake/build/bin
  printf '#!/usr/bin/env bash\\nexit 0\\n' > .lake/build/bin/bayn-model
  cat > .lake/build/bin/bayn-export <<'EXP'
#!/usr/bin/env bash
set -euo pipefail
touch "$EXPORT_RUNNING"
if [[ "\${WAIT_FOR_OVERLAP:-0}" == 1 ]]; then
  for _ in $(seq 1 250); do [[ -f "$OVERLAP_MARK" ]] && break; sleep 0.02; done
fi
printf '{"modules":["Bayn"],"declarations":[],"runtimeImplementations":[]}' > "$1"
rm -f "$EXPORT_RUNNING"; touch "$EXPORT_DONE"; echo '{"decl":"ok"}'
EXP
  chmod +x .lake/build/bin/bayn-model .lake/build/bin/bayn-export; exit 0
fi
[[ "\${1:-}" == env ]] && { shift; exec "$@"; }
if [[ "\${1:-}" == check && "\${2:-}" == --from-export ]]; then
  echo "lake $*" > "$RUN_DIR/lake"; [[ "$REJECT" != lake ]]; exit
fi
exit 2`,
      )
      writeExec(
        binDir,
        'bwrap',
        `export_bound=0; cfg=''
args=("$@")
for ((i = 0; i < \${#args[@]}; i++)); do
  [[ "\${args[i]}" == --ro-bind && "\${args[i+2]:-}" == /tmp/bayn.ndjson ]] && export_bound=1
  [[ "\${args[i]}" == --ro-bind && "\${args[i+2]:-}" == /tmp/nanoda.json ]] && cfg="\${args[i+1]}"
done
while [[ "$1" != -- ]]; do shift; done; shift
[[ "$1" == bash ]] && { shift; exec bash "$@"; }
[[ "$1" == */lake ]] && exec "$@"
[[ "$export_bound" -eq 1 ]] || exit 9
k="\${1##*/}"
[[ "$k" == nanoda_bin ]] && cp "$cfg" "$RUN_DIR/nanoda.json"
echo "$k \${*:2}" > "$RUN_DIR/$k"
[[ "$REJECT" != "$k" ]]`,
      )

      const baseEnv = {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env['PATH'] ?? ''}`,
        BAYN_TEST_POSTGRES_URL: 'postgresql://bayn:bayn@127.0.0.1:5432/bayn_formal_test',
        POSTGRES_CONTAINER: 'pg-container-id',
        EXPORT_RUNNING: join(stateDir, 'export-running'),
        EXPORT_DONE: join(stateDir, 'export-done'),
        OVERLAP_MARK: join(stateDir, 'overlap'),
      }
      const expected: Record<string, string> = {
        lake: 'lake check --from-export ',
        'leanchecker-paranoid': 'leanchecker-paranoid --silent --from-export /tmp/bayn.ndjson',
        lean4lean: 'lean4lean --import /tmp/bayn.ndjson',
        nanoda_bin: 'nanoda_bin /tmp/nanoda.json',
        'con-leche': 'con-leche /tmp/bayn.ndjson',
        'con-ron': 'con-ron /tmp/bayn.ndjson',
      }
      for (const reject of ['none', ...Object.keys(expected)]) {
        const runDir = join(stateDir, `r-${reject}`)
        mkdirSync(runDir, { recursive: true })
        rmSync(baseEnv.OVERLAP_MARK, { force: true })
        rmSync(baseEnv.EXPORT_DONE, { force: true })
        expect(
          await runLeanFormalValidation({
            formalDir,
            env: { ...baseEnv, RUN_DIR: runDir, REJECT: reject, WAIT_FOR_OVERLAP: reject === 'none' ? '1' : '0' },
          }),
          reject,
        ).toBe(reject === 'none' ? 0 : 1)
        for (const [k, cmd] of Object.entries(expected)) {
          const got = readFileSync(join(runDir, k), 'utf8').trim()
          if (k === 'lake') expect(got.startsWith(cmd)).toBe(true)
          else expect(got).toBe(cmd)
        }
        expect(JSON.parse(readFileSync(join(runDir, 'nanoda.json'), 'utf8'))).toEqual(NANODA_CONFIG)
        expect(readdirSync(join(formalDir, '.lake')).some((e) => e.startsWith('bayn-export'))).toBe(false)
        if (reject === 'none') expect(existsSync(baseEnv.OVERLAP_MARK)).toBe(true)
      }

      // Writable sandbox, upgraded toolchain, failed test, and skipped test must all fail closed.
      const failDir = join(stateDir, 'fail')
      mkdirSync(failDir, { recursive: true })
      expect(
        await runLeanFormalValidation({
          formalDir,
          env: { ...baseEnv, RUN_DIR: failDir, REJECT: 'none', MOCK_MOUNT_OPTS: 'rw' },
        }),
      ).not.toBe(0)
      writeFileSync(join(formalDir, 'lean-toolchain'), 'leanprover/lean4:v4.36.0\n')
      expect(await runLeanFormalValidation({ formalDir, env: { ...baseEnv, RUN_DIR: failDir, REJECT: 'none' } })).toBe(
        1,
      )
      writeFileSync(join(formalDir, 'lean-toolchain'), `${EXPECTED_KERNEL_TOOLCHAIN}\n`)
      writeFileSync(
        join(formalDir, 'conformance/safety.test.ts'),
        "import { test } from 'bun:test'\ntest.skip('skipped', () => {})\n",
      )
      expect(await runLeanFormalValidation({ formalDir, env: { ...baseEnv, RUN_DIR: failDir, REJECT: 'none' } })).toBe(
        1,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  test('priority pool starts heavy kernels immediately after export, caps PG at 2, queues nanoda last, and clears queue on abort', async () => {
    const pool = createPriorityPool({ maxConcurrency: 4, groupLimits: { pg: 2 } })
    const started: string[] = []
    let pgActive = 0
    let pgPeak = 0
    const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
    const gateFor = (name: string) => {
      let g = gates.get(name)
      if (g === undefined) {
        g = Promise.withResolvers<void>()
        gates.set(name, g)
      }
      return g
    }
    const makeTask = (label: string, group?: string) => ({
      label,
      ...(group === undefined ? {} : { group }),
      run: async () => {
        started.push(label)
        if (group === 'pg') {
          pgActive += 1
          pgPeak = Math.max(pgPeak, pgActive)
        }
        await gateFor(label).promise
        if (group === 'pg') pgActive -= 1
      },
    })

    // Start export + model-only conformance + 4 PG tasks (max 2 PG concurrent).
    pool.enqueueBack(makeTask('bayn-export'))
    pool.enqueueBack(makeTask('model-only'))
    pool.enqueueBack(makeTask('pg-0', 'pg'))
    pool.enqueueBack(makeTask('pg-1', 'pg'))
    pool.enqueueBack(makeTask('pg-2', 'pg'))
    pool.enqueueBack(makeTask('pg-3', 'pg'))
    await new Promise((resolveTick) => setTimeout(resolveTick, 0))
    expect(started).toEqual(['bayn-export', 'model-only', 'pg-0', 'pg-1'])
    expect(pgPeak).toBe(2)

    // When export completes while model-only and PG are still running, enqueue heavy kernels at front
    // and lighter/multi-threaded tasks at back (nanoda_bin strictly last).
    pool.enqueueFront([makeTask('lean4lean'), makeTask('lake-check'), makeTask('leanchecker-paranoid')])
    pool.enqueueBack(makeTask('con-leche'))
    pool.enqueueBack(makeTask('export-conformance'))
    pool.enqueueBack(makeTask('con-ron'))
    pool.enqueueBack(makeTask('nanoda_bin'))
    pool.finishAdding()

    gateFor('bayn-export').resolve()
    await new Promise((resolveTick) => setTimeout(resolveTick, 0))
    // lean4lean starts immediately without waiting for model-only or PG tasks.
    expect(started).toContain('lean4lean')
    expect(started).not.toContain('pg-2')

    gateFor('pg-0').resolve()
    gateFor('pg-1').resolve()
    await new Promise((resolveTick) => setTimeout(resolveTick, 0))
    expect(started.slice(4, 7)).toEqual(['lean4lean', 'lake-check', 'leanchecker-paranoid'])

    // Remaining slots drain pg-2, pg-3, con-leche, export-conformance, con-ron, nanoda_bin (last).
    gateFor('model-only').resolve()
    for (const label of ['pg-2', 'pg-3', 'con-leche', 'export-conformance', 'con-ron', 'nanoda_bin']) {
      await new Promise((resolveTick) => setTimeout(resolveTick, 0))
      gateFor(label).resolve()
    }
    for (const label of ['lean4lean', 'lake-check', 'leanchecker-paranoid']) gateFor(label).resolve()
    await pool.done
    expect(pgPeak).toBe(2)
    expect(started.at(-1)).toBe('nanoda_bin')
    expect(started.indexOf('con-ron')).toBeLessThan(started.indexOf('nanoda_bin'))

    // clearQueue drops queued work and resolves promptly once in-flight task exits.
    const abortPool = createPriorityPool({ maxConcurrency: 1 })
    const abortStarted: string[] = []
    const first = Promise.withResolvers<void>()
    abortPool.enqueueBack({
      label: 'first',
      run: async () => {
        abortStarted.push('first')
        await first.promise
        abortPool.clearQueue()
        abortPool.finishAdding()
      },
    })
    abortPool.enqueueBack({
      label: 'never',
      run: async () => {
        abortStarted.push('never')
      },
    })
    await new Promise((resolveTick) => setTimeout(resolveTick, 0))
    first.resolve()
    await abortPool.done
    expect(abortStarted).toEqual(['first'])
  })

  test('verify:formal aborts immediately on bayn-export failure and skips kernels', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bayn-orch-abort-'))
    try {
      const binDir = join(dir, 'bin')
      const stateDir = join(dir, 'state')
      mkdirSync(binDir, { recursive: true })
      mkdirSync(stateDir, { recursive: true })
      const formalDir = makeMockFormalDir(dir)
      writeExec(
        binDir,
        'lean',
        `[[ "\${1:-}" == --version ]] && { echo 'Lean (version 4.35.0, x86_64-unknown-linux-gnu, commit deadbeef)'; exit 0; }
[[ "\${1:-}" == --print-prefix ]] && { echo "${dir}"; exit 0; }
exit 2`,
      )
      writeExec(binDir, 'findmnt', 'echo "ro,relatime"')
      writeExec(binDir, 'git', '[[ "$1" == ls-files ]] && { printf "Bayn.lean\\0"; exit 0; }; exit 2')
      writeExec(
        binDir,
        'lake',
        `if [[ "\${1:-}" == -q && "\${2:-}" == build ]]; then
  mkdir -p .lake/build/bin
  printf '#!/usr/bin/env bash\\nexit 0\\n' > .lake/build/bin/bayn-model
  printf '#!/usr/bin/env bash\\necho "export boom" >&2\\nexit 7\\n' > .lake/build/bin/bayn-export
  chmod +x .lake/build/bin/bayn-model .lake/build/bin/bayn-export; exit 0
fi
[[ "\${1:-}" == env ]] && { shift; exec "$@"; }
echo "kernel should not run" > "${stateDir}/ran-kernel"; exit 9`,
      )
      writeExec(
        binDir,
        'bwrap',
        `while [[ "$1" != -- ]]; do shift; done; shift
[[ "$1" == bash ]] && { shift; exec bash "$@"; }
exec "$@"`,
      )
      const code = await runLeanFormalValidation({
        formalDir,
        env: { ...process.env, PATH: `${binDir}${delimiter}${process.env['PATH'] ?? ''}` },
      })
      expect(code).toBe(7)
      expect(existsSync(join(stateDir, 'ran-kernel'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('complement-regex sharding partitions dynamic suffixed and multiline tests exactly once in bun test', () => {
    const entrySource = readFileSync(join(serviceRoot, 'src/db/entry-inference-postgres.integration.test.ts'), 'utf8')
    const matched = discoverStaticTestNames(entrySource, 'conform to Lean')
    expect(matched).toHaveLength(2)
    const [headTitle, tailTitle] = matched
    if (headTitle === undefined || tailTitle === undefined) throw new Error('Expected two Lean conformance test titles')
    const shards = buildCompleteShardPatterns('conform to Lean', matched)
    expect(shards).toHaveLength(2)
    for (const candidate of [
      `suite ${headTitle}`,
      `suite ${headTitle} (replay variant)`,
      `suite ${tailTitle}`,
      `outer\nmultiline ${headTitle}`,
      `outer\nmultiline ${headTitle}\nsuffix`,
      'outer\nmultiline line1\nsecond conform to Lean',
      'suite unrelated test',
    ]) {
      expect(
        shards.filter((s) => new RegExp(s.pattern).test(candidate)),
        candidate,
      ).toHaveLength(/conform to Lean/.test(candidate) ? 1 : 0)
    }
    expect(buildCompleteShardPatterns('conform to Lean', ['only one conform to Lean'])).toEqual([
      { label: 'all', pattern: 'conform to Lean' },
    ])

    const dir = mkdtempSync(join(tmpdir(), 'bayn-shards-'))
    try {
      const fixturePath = join(dir, 'dynamic-shards.test.ts')
      const logPath = join(dir, 'executed.log')
      const fixtureSource = `import { describe, expect, test } from 'bun:test'
import { appendFileSync } from 'node:fs'
const head = ${JSON.stringify(headTitle)}
const tail = ${JSON.stringify(tailTitle)}
const record = (label: string) => {
  appendFileSync(${JSON.stringify(logPath)}, \`\${JSON.stringify(label)}\\n\`)
  expect(true).toBe(true)
}
describe('outer\\nmultiline', () => {
  test(${JSON.stringify(headTitle)}, () => record('static-head'))
  test(\`\${head} (replay variant)\`, () => record('dynamic-suffixed'))
  test(\`prefix \${head}\`, () => record('dynamic-prefixed'))
  test(${JSON.stringify(tailTitle)}, () => record('static-tail'))
  test(\`line1\\n\${head}\`, () => record('multiline-prefix'))
  test(\`\${head}\\nsuffix\`, () => record('multiline-suffix'))
  test('line1\\nsecond conform to Lean', () => record('multiline-complement'))
  test('unrelated test', () => record('unrelated'))
})
`
      writeFileSync(fixturePath, fixtureSource)
      expect(discoverStaticTestNames(fixtureSource, 'conform to Lean')).toEqual([headTitle, tailTitle])

      const runWithPattern = (pattern: string, xmlName: string) => {
        rmSync(logPath, { force: true })
        const xmlPath = join(dir, xmlName)
        const proc = Bun.spawnSync(
          [
            'bun',
            'test',
            '--reporter=junit',
            `--reporter-outfile=${xmlPath}`,
            fixturePath,
            '--test-name-pattern',
            pattern,
          ],
          { cwd: dir, stdout: 'pipe', stderr: 'pipe' },
        )
        expect(proc.exitCode).toBe(0)
        const executed = readFileSync(logPath, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as string)
        const verified = verifyJunitReport(xmlPath, {
          expectedFiles: [fixturePath],
          minExecuted: 1,
          baseDir: dir,
          filterPattern: pattern,
        })
        expect(verified.executed).toBe(executed.length)
        return executed
      }

      const baseline = runWithPattern('conform to Lean', 'baseline.xml')
      const perShard = shards.map((shard, index) => runWithPattern(shard.pattern, `shard-${index}.xml`))
      const combined = perShard.flat()
      expect(combined.toSorted((a, b) => a.localeCompare(b))).toEqual(baseline.toSorted((a, b) => a.localeCompare(b)))
      expect(new Set(combined).size).toBe(combined.length)
      expect(combined.filter((label) => label === 'dynamic-suffixed')).toHaveLength(1)
      expect(combined.filter((label) => label === 'multiline-prefix')).toHaveLength(1)
      expect(combined.filter((label) => label === 'multiline-suffix')).toHaveLength(1)
      expect(combined.filter((label) => label === 'multiline-complement')).toHaveLength(1)
      expect(combined).not.toContain('unrelated')

      expect(localPostgresTestUrl('postgresql://bayn:bayn@127.0.0.1:5432/bayn_formal_test').pathname).toBe(
        '/bayn_formal_test',
      )
      expect(() => localPostgresTestUrl('postgresql://bayn:bayn@prod.internal:5432/bayn_formal_test')).toThrow()
      expect(() => localPostgresTestUrl('postgresql://bayn:bayn@127.0.0.1:5432/bayn_prod')).toThrow()

      const base = `<?xml version="1.0"?><testsuites tests="2" failures="0" skipped="1"><testsuite file="a.test.ts"><testcase name="a&#10;conform to Lean" classname="inner &gt; outer" /><testcase name="b other" classname="s"><skipped /></testcase></testsuite></testsuites>`
      const skippedMatch = base.replace(
        '<testcase name="a&#10;conform to Lean" classname="inner &gt; outer" />',
        '<testcase name="a&#10;conform to Lean" classname="inner &gt; outer"><skipped /></testcase>',
      )
      writeFileSync(join(dir, 'filtered.xml'), base)
      writeFileSync(join(dir, 'skip-match.xml'), skippedMatch)
      expect(
        verifyJunitReport(join(dir, 'filtered.xml'), {
          expectedFiles: ['a.test.ts'],
          baseDir: dir,
          filterPattern: shards[1]?.pattern,
        }).executed,
      ).toBe(1)
      expect(() => verifyJunitReport(join(dir, 'filtered.xml'), { baseDir: dir })).toThrow()
      expect(() =>
        verifyJunitReport(join(dir, 'skip-match.xml'), { baseDir: dir, filterPattern: shards[1]?.pattern }),
      ).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
