import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'

import { SQL } from 'bun'

export const EXPECTED_KERNEL_TOOLCHAIN = 'leanprover/lean4:v4.35.0'
export const DEFAULT_KERNEL_CONCURRENCY = 3
export const MIN_KERNEL_CONCURRENCY = 1
export const MAX_KERNEL_CONCURRENCY = 6

export const NANODA_CONFIG = {
  use_stdin: false,
  export_file_path: '/tmp/bayn.ndjson',
  permitted_axioms: ['propext', 'Classical.choice', 'Quot.sound'],
  unpermitted_axiom_hard_error: false,
  num_threads: 4,
  nat_extension: true,
  string_extension: true,
} as const

export const EXPECTED_LEAN_CONFORMANCE_FILES = [
  'lean.test.ts',
  'export.test.ts',
  'economics.test.ts',
  'reliability.test.ts',
  'safety.test.ts',
  'reconciliation.test.ts',
  'sequential-confidence.test.ts',
  'compounding.test.ts',
] as const

const EXPORT_DEPENDENCY_PATTERN = /\b(bayn-proof-scope|bayn-export|check-kernels|bwrap)\b|\.lake\b/

export type KernelSpec = {
  readonly name: string
  readonly cmd: readonly string[]
}

export type PoolJobResult = {
  readonly name: string
  readonly exitCode: number
  readonly durationMs: number
  readonly stdout: string
  readonly stderr: string
}

export type ConformancePartition = {
  readonly modelOnly: readonly string[]
  readonly postExport: readonly string[]
}

export type TestShard = {
  readonly label: string
  readonly pattern: string
}

export type JunitTestcase = {
  readonly name: string
  readonly classname: string
  readonly skipped: boolean
  readonly failed: boolean
  readonly errored: boolean
}

export type JunitSummary = {
  readonly tests: number
  readonly failures: number
  readonly errors: number
  readonly skipped: number
  readonly executed: number
  readonly suites: readonly string[]
  readonly testcases: readonly JunitTestcase[]
}

export const parseKernelConcurrency = (raw: string | undefined): number => {
  if (raw === undefined || raw.trim() === '') return DEFAULT_KERNEL_CONCURRENCY
  if (!/^[1-6]$/.test(raw.trim())) {
    throw new Error(
      `BAYN_FORMAL_KERNEL_CONCURRENCY must be an integer between ${MIN_KERNEL_CONCURRENCY} and ${MAX_KERNEL_CONCURRENCY}, got ${JSON.stringify(raw)}`,
    )
  }
  return Number(raw.trim())
}

export const buildSandboxArgs = (projectDir: string, leanPrefix: string, currentPath: string): readonly string[] => [
  '--ro-bind',
  '/',
  '/',
  '--tmpfs',
  '/home',
  '--tmpfs',
  '/root',
  '--tmpfs',
  '/run',
  '--tmpfs',
  '/var',
  '--tmpfs',
  '/tmp',
  '--dir',
  '/tmp/home',
  '--dev',
  '/dev',
  '--proc',
  '/proc',
  '--clearenv',
  '--ro-bind',
  projectDir,
  projectDir,
  '--ro-bind',
  leanPrefix,
  leanPrefix,
  '--bind',
  join(projectDir, '.lake'),
  join(projectDir, '.lake'),
  '--setenv',
  'PATH',
  `${join(leanPrefix, 'bin')}:${currentPath}`,
  '--setenv',
  'HOME',
  '/tmp/home',
  '--setenv',
  'LEAN_ABORT_ON_PANIC',
  '1',
  '--unshare-all',
  '--die-with-parent',
  '--new-session',
  '--chdir',
  projectDir,
]

const buildKernelSandboxCmd = (
  leanPrefix: string,
  exportFile: string,
  nanodaConfigPath: string,
  kernel: string,
  args: readonly string[],
): readonly string[] => [
  'bwrap',
  '--ro-bind',
  '/',
  '/',
  '--tmpfs',
  '/home',
  '--tmpfs',
  '/root',
  '--tmpfs',
  '/run',
  '--tmpfs',
  '/var',
  '--tmpfs',
  '/tmp',
  '--dir',
  '/tmp/home',
  '--dev',
  '/dev',
  '--proc',
  '/proc',
  '--clearenv',
  '--ro-bind',
  leanPrefix,
  leanPrefix,
  '--ro-bind',
  exportFile,
  '/tmp/bayn.ndjson',
  '--ro-bind',
  nanodaConfigPath,
  '/tmp/nanoda.json',
  '--setenv',
  'LEAN_ABORT_ON_PANIC',
  '1',
  '--setenv',
  'HOME',
  '/tmp/home',
  '--unshare-all',
  '--die-with-parent',
  '--new-session',
  '--chdir',
  '/tmp',
  '--',
  join(leanPrefix, 'bin', kernel),
  ...args,
]

/**
 * Exact six independent Lean 4.35.0 kernel checks matching services/bayn/formal/check-kernels.sh,
 * ordered longest-processing-time-first so heavy single-threaded checkers overlap instead of
 * waiting behind a rigid 3+3 wave barrier.
 */
export const buildKernelSpecs = (
  leanPrefix: string,
  exportFile: string,
  nanodaConfigPath: string,
): readonly KernelSpec[] => [
  {
    name: 'con-leche',
    cmd: buildKernelSandboxCmd(leanPrefix, exportFile, nanodaConfigPath, 'con-leche', ['/tmp/bayn.ndjson']),
  },
  {
    name: 'lean4lean',
    cmd: buildKernelSandboxCmd(leanPrefix, exportFile, nanodaConfigPath, 'lean4lean', ['--import', '/tmp/bayn.ndjson']),
  },
  {
    name: 'con-ron',
    cmd: buildKernelSandboxCmd(leanPrefix, exportFile, nanodaConfigPath, 'con-ron', ['/tmp/bayn.ndjson']),
  },
  {
    name: 'Lean default + axiom check',
    cmd: [join(leanPrefix, 'bin', 'lake'), 'check', '--from-export', exportFile],
  },
  {
    name: 'leanchecker-paranoid',
    cmd: buildKernelSandboxCmd(leanPrefix, exportFile, nanodaConfigPath, 'leanchecker-paranoid', [
      '--silent',
      '--from-export',
      '/tmp/bayn.ndjson',
    ]),
  },
  {
    name: 'nanoda_bin',
    cmd: buildKernelSandboxCmd(leanPrefix, exportFile, nanodaConfigPath, 'nanoda_bin', ['/tmp/nanoda.json']),
  },
]

export const runBoundedPool = async <T, R>(
  items: readonly T[],
  maxConcurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<readonly R[]> => {
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
    throw new Error(`maxConcurrency must be a positive integer, got ${maxConcurrency}`)
  }
  const results = Array.from<R>({ length: items.length })
  let nextIndex = 0
  const laneCount = Math.min(maxConcurrency, items.length)
  const lanes = Array.from({ length: laneCount }, async () => {
    while (nextIndex < items.length) {
      const current = nextIndex
      nextIndex += 1
      const item = items[current]
      if (item === undefined) break
      results[current] = await worker(item, current)
    }
  })
  await Promise.all(lanes)
  return results
}

export const partitionConformanceFiles = (formalDir: string): ConformancePartition => {
  const conformanceDir = join(formalDir, 'conformance')
  const discovered = readdirSync(conformanceDir)
    .filter((entry) => entry.endsWith('.test.ts') && entry !== 'tla.test.ts')
    .sort()

  for (const required of EXPECTED_LEAN_CONFORMANCE_FILES) {
    if (!discovered.includes(required)) {
      throw new Error(`Expected Lean conformance suite missing from ${conformanceDir}: ${required}`)
    }
  }

  const modelOnly: string[] = []
  const postExport: string[] = []
  const knownModelOnly = new Set<string>(EXPECTED_LEAN_CONFORMANCE_FILES.filter((file) => file !== 'export.test.ts'))

  for (const file of discovered) {
    const fullPath = join(conformanceDir, file)
    const source = readFileSync(fullPath, 'utf8')
    if (knownModelOnly.has(file) && !EXPORT_DEPENDENCY_PATTERN.test(source)) {
      modelOnly.push(fullPath)
    } else {
      postExport.push(fullPath)
    }
  }

  return { modelOnly, postExport }
}

const escapeRegex = (literal: string): string => literal.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')

export const discoverStaticTestNames = (sourceText: string, pattern: string): readonly string[] => {
  const regex = new RegExp(pattern)
  const names: string[] = []
  const seen = new Set<string>()
  const testCallPattern =
    /\b(?:test|it)(?:\.(?:skipIf|only|concurrent)\s*\([^)]*\))?\s*\(\s*(['"])((?:\\.|(?!\1)[^\\\n])+)\1/g

  for (const match of sourceText.matchAll(testCallPattern)) {
    const raw = match[2]
    if (raw === undefined) continue
    const title = raw.replaceAll(/\\(['"\\])/g, '$1')
    if (regex.test(title) && !seen.has(title)) {
      seen.add(title)
      names.push(title)
    }
  }
  return names
}

/**
 * Partitions a test-name regex into disjoint shards whose union mathematically covers 100% of
 * tests matching `pattern`, including any future or dynamically generated tests (via the final
 * negative-lookahead complement shard).
 */
export const buildCompleteShardPatterns = (pattern: string, matchedNames: readonly string[]): readonly TestShard[] => {
  if (matchedNames.length < 2) {
    return [{ label: 'all', pattern }]
  }
  const regex = new RegExp(pattern)
  for (const name of matchedNames) {
    if (!regex.test(name)) {
      return [{ label: 'all', pattern }]
    }
  }
  for (let i = 0; i < matchedNames.length; i += 1) {
    for (let j = 0; j < matchedNames.length; j += 1) {
      if (i !== j && matchedNames[j]?.includes(matchedNames[i] ?? '')) {
        return [{ label: 'all', pattern }]
      }
    }
  }

  const head = matchedNames.slice(0, -1)
  const tail = matchedNames[matchedNames.length - 1]
  if (tail === undefined) {
    return [{ label: 'all', pattern }]
  }

  const escapedHead = head.map(escapeRegex)
  const shards: TestShard[] = head.map((name, index) => ({
    label: name,
    pattern: `${escapedHead[index]}$`,
  }))
  shards.push({
    label: `${tail} (+ complement)`,
    pattern: `^(?!.*(?:${escapedHead.join('|')})).*(?:${pattern})`,
  })
  return shards
}

const decodeXmlEntities = (value: string): string =>
  value
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')

const readXmlAttribute = (tag: string, name: string): string | undefined => {
  const match = new RegExp(`\\b${name}="([^"]*)"`).exec(tag)
  return match?.[1] === undefined ? undefined : decodeXmlEntities(match[1])
}

export const parseJunitXml = (xmlText: string): JunitSummary => {
  const rootMatch = /<testsuites\b[^>]*>/.exec(xmlText)
  if (rootMatch === null) {
    throw new Error('Expected a Bun JUnit XML <testsuites> root element')
  }
  const rootTag = rootMatch[0]
  const tests = Number(readXmlAttribute(rootTag, 'tests') ?? 'NaN')
  const failures = Number(readXmlAttribute(rootTag, 'failures') ?? '0')
  const errors = Number(readXmlAttribute(rootTag, 'errors') ?? '0')
  const skipped = Number(readXmlAttribute(rootTag, 'skipped') ?? '0')
  if (
    !Number.isInteger(tests) ||
    !Number.isInteger(failures) ||
    !Number.isInteger(errors) ||
    !Number.isInteger(skipped)
  ) {
    throw new Error(`Invalid numeric counts in JUnit root tag: ${rootTag}`)
  }

  const suites = new Set<string>()
  for (const match of xmlText.matchAll(/<testsuite\b[^>]*>/g)) {
    const file = readXmlAttribute(match[0], 'file')
    if (file !== undefined && file !== '') suites.add(file)
  }

  const testcases: JunitTestcase[] = []
  const testcasePattern = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g
  for (const match of xmlText.matchAll(testcasePattern)) {
    const attrs = match[1] ?? ''
    const body = match[2] ?? ''
    testcases.push({
      name: readXmlAttribute(attrs, 'name') ?? '',
      classname: readXmlAttribute(attrs, 'classname') ?? '',
      skipped: /<skipped\b/.test(body),
      failed: /<failure\b/.test(body),
      errored: /<error\b/.test(body),
    })
  }

  const failureTags = testcases.filter((tc) => tc.failed).length
  const errorTags = testcases.filter((tc) => tc.errored).length
  const skippedTags = testcases.filter((tc) => tc.skipped).length
  const totalSkipped = Math.max(skipped, skippedTags)

  return {
    tests,
    failures: Math.max(failures, failureTags),
    errors: Math.max(errors, errorTags),
    skipped: totalSkipped,
    executed: Math.max(0, tests - totalSkipped),
    suites: [...suites].sort((a, b) => a.localeCompare(b)),
    testcases,
  }
}

export const verifyJunitReport = (
  reportPath: string,
  options: {
    readonly expectedFiles?: readonly string[]
    readonly minExecuted?: number
    readonly baseDir?: string
    readonly filterPattern?: string
  },
): JunitSummary => {
  if (!existsSync(reportPath)) {
    throw new Error(`Expected JUnit report was not written: ${reportPath}`)
  }
  const summary = parseJunitXml(readFileSync(reportPath, 'utf8'))
  const minExecuted = options.minExecuted ?? 1
  if (summary.failures > 0 || summary.errors > 0) {
    throw new Error(`JUnit report recorded failures=${summary.failures} errors=${summary.errors} (${reportPath})`)
  }
  if (options.filterPattern === undefined) {
    if (summary.skipped > 0) {
      throw new Error(`JUnit report recorded ${summary.skipped} skipped test(s), which is disallowed (${reportPath})`)
    }
  } else {
    const filterRegex = new RegExp(options.filterPattern)
    for (const tc of summary.testcases) {
      const fullName = tc.classname === '' ? tc.name : `${tc.classname} ${tc.name}`
      if (tc.skipped && (filterRegex.test(fullName) || filterRegex.test(tc.name))) {
        throw new Error(`Matched testcase was skipped instead of executed: ${fullName} (${reportPath})`)
      }
    }
  }
  if (summary.executed < minExecuted) {
    throw new Error(
      `JUnit report executed ${summary.executed} test(s), expected at least ${minExecuted} (${reportPath})`,
    )
  }
  if (options.expectedFiles !== undefined && options.expectedFiles.length > 0) {
    const baseDir = options.baseDir ?? process.cwd()
    const reported = new Set(summary.suites.map((suite) => resolve(baseDir, suite)))
    for (const expected of options.expectedFiles) {
      const resolvedExpected = resolve(baseDir, expected)
      if (!reported.has(resolvedExpected)) {
        throw new Error(
          `Expected test file missing from JUnit report: ${relative(baseDir, resolvedExpected)} (reported: ${summary.suites.join(', ')})`,
        )
      }
    }
  }
  return summary
}

export const localPostgresTestUrl = (value: string | undefined): URL => {
  if (value === undefined || value.trim() === '') {
    throw new Error('BAYN_TEST_POSTGRES_URL must name an isolated local _test PostgreSQL database')
  }
  const url = new URL(value)
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !url.pathname.endsWith('_test') ||
    url.searchParams.has('host') ||
    url.searchParams.has('dbname')
  ) {
    throw new Error('Formal PostgreSQL orchestration requires a local _test database URL')
  }
  return url
}

type ManagedChild = {
  readonly proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'>
  readonly name: string
}

const createProcessTracker = () => {
  const active = new Set<ManagedChild>()
  const killAll = () => {
    for (const child of active) {
      try {
        child.proc.kill('SIGTERM')
      } catch {
        // Process already exited.
      }
    }
  }

  const run = async (
    name: string,
    cmd: readonly string[],
    options: { readonly cwd: string; readonly env: Record<string, string | undefined>; readonly stdoutFile?: string },
  ): Promise<PoolJobResult> => {
    const startedAt = performance.now()
    if (options.stdoutFile !== undefined) {
      const proc = Bun.spawn([...cmd], {
        cwd: options.cwd,
        env: options.env,
        stdin: 'ignore',
        stdout: Bun.file(options.stdoutFile),
        stderr: 'pipe',
      })
      const tracked: ManagedChild = { proc: proc as unknown as Bun.Subprocess<'ignore', 'pipe', 'pipe'>, name }
      active.add(tracked)
      try {
        const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()])
        return { name, exitCode, durationMs: Math.round(performance.now() - startedAt), stdout: '', stderr }
      } finally {
        active.delete(tracked)
      }
    }

    const proc = Bun.spawn([...cmd], {
      cwd: options.cwd,
      env: options.env,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const tracked: ManagedChild = { proc, name }
    active.add(tracked)
    try {
      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      return { name, exitCode, durationMs: Math.round(performance.now() - startedAt), stdout, stderr }
    } finally {
      active.delete(tracked)
    }
  }

  return { run, killAll }
}

const commandOnPath = (tool: string, env: Record<string, string | undefined>): string | null => {
  const pathEnv = env['PATH'] ?? ''
  return Bun.which(tool, { PATH: pathEnv })
}

export type LeanFormalOptions = {
  readonly formalDir: string
  readonly env?: Record<string, string | undefined>
  readonly kernelConcurrency?: number
  readonly conformanceParallel?: number
}

export const runLeanFormalValidation = async (options: LeanFormalOptions): Promise<number> => {
  const env: Record<string, string | undefined> = { ...process.env, ...options.env }
  if (process.platform !== 'linux') {
    console.error('Formal verification requires Linux with bubblewrap. Run this command in a Linux VM or container.')
    return 1
  }

  for (const tool of ['lean', 'bun', 'bwrap', 'findmnt', 'git']) {
    if (commandOnPath(tool, env) === null) {
      console.error(`Formal verification requires ${tool} on PATH.`)
      return 1
    }
  }

  const projectDir = resolve(options.formalDir)
  const toolchainRaw = readFileSync(join(projectDir, 'lean-toolchain'), 'utf8').trim()
  if (toolchainRaw !== EXPECTED_KERNEL_TOOLCHAIN) {
    console.error('Review the parallel checker commands against the new Lake.CLI.Check before upgrading.')
    return 1
  }

  const expectedVersion = toolchainRaw.replace(/^leanprover\/lean4:v/, '')
  const versionCheck = Bun.spawnSync(['lean', '--version'], { cwd: projectDir, env, stdout: 'pipe', stderr: 'pipe' })
  const actualVersion = new TextDecoder().decode(versionCheck.stdout).trim()
  if (versionCheck.exitCode !== 0 || !actualVersion.startsWith(`Lean (version ${expectedVersion},`)) {
    console.error(`Formal verification requires Lean ${expectedVersion} from lean-toolchain.`)
    return 1
  }

  const prefixCheck = Bun.spawnSync(['lean', '--print-prefix'], {
    cwd: projectDir,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (prefixCheck.exitCode !== 0) {
    console.error(`Failed to determine Lean prefix: ${new TextDecoder().decode(prefixCheck.stderr)}`)
    return 1
  }
  const leanPrefix = new TextDecoder().decode(prefixCheck.stdout).trim()

  const gitFiles = Bun.spawnSync(['git', 'ls-files', '-z', '--', '*.lean', ':!:Export.lean'], {
    cwd: projectDir,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (gitFiles.exitCode !== 0) {
    console.error(`Failed to enumerate tracked Lean model modules: ${new TextDecoder().decode(gitFiles.stderr)}`)
    return 1
  }
  const sources = new TextDecoder().decode(gitFiles.stdout).split('\0').filter(Boolean)
  if (sources.length === 0) {
    console.error('No tracked Lean model modules to verify.')
    return 1
  }
  const modules = sources.map((source) => source.replace(/\.lean$/, '').replaceAll('/', '.'))
  const targets = modules.map((module) => `+${module}`)

  const kernelConcurrency = options.kernelConcurrency ?? parseKernelConcurrency(env['BAYN_FORMAL_KERNEL_CONCURRENCY'])
  const conformanceParallel = options.conformanceParallel ?? 2
  const conformance = partitionConformanceFiles(projectDir)

  mkdirSync(join(projectDir, '.lake'), { recursive: true })
  const scopeFile = join(projectDir, '.lake', 'bayn-proof-scope.json')
  rmSync(scopeFile, { force: true })

  // Keep temporary NDJSON export and JUnit reports outside .lake so they never leak into CI caches.
  const scratchDir = mkdtempSync(join(tmpdir(), 'bayn-formal-run-'))
  const exportFile = join(scratchDir, 'bayn-export.ndjson')
  const nanodaConfigPath = join(scratchDir, 'nanoda.json')
  const modelJunitPath = join(scratchDir, 'conformance-model.xml')
  const exportJunitPath = join(scratchDir, 'conformance-export.xml')
  writeFileSync(nanodaConfigPath, `${JSON.stringify(NANODA_CONFIG, null, 2)}\n`)

  const tracker = createProcessTracker()
  const onSignal = () => {
    tracker.killAll()
    rmSync(scratchDir, { recursive: true, force: true })
    process.exit(1)
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)

  try {
    const sandbox = buildSandboxArgs(projectDir, leanPrefix, env['PATH'] ?? '')

    const buildResult = await tracker.run(
      'Lean sandboxed build',
      [
        'bwrap',
        ...sandbox,
        '--',
        'bash',
        '-euc',
        `lean_prefix="$1"
shift
for path in "$PWD" "$lean_prefix"; do
  options="$(findmnt --noheadings --output VFS-OPTIONS --target "$path")"
  if [[ ",$options," != *,ro,* ]]; then
    echo "Formal build sandbox requires a read-only mount for $path." >&2
    exit 1
  fi
done
exec "$lean_prefix/bin/lake" -q build bayn-model bayn-export "$@"`,
        'bash',
        leanPrefix,
        ...targets,
      ],
      { cwd: projectDir, env },
    )
    if (buildResult.stdout !== '') process.stdout.write(buildResult.stdout)
    if (buildResult.stderr !== '') process.stderr.write(buildResult.stderr)
    if (buildResult.exitCode !== 0) {
      console.error(`Lean sandboxed build failed with exit code ${buildResult.exitCode}`)
      return buildResult.exitCode
    }
    console.log(`Built bayn-model, bayn-export, and ${modules.length} modules in ${buildResult.durationMs}ms`)

    const formalExecutable = join(projectDir, '.lake', 'build', 'bin', 'bayn-model')
    const conformanceEnv: Record<string, string | undefined> = {
      ...env,
      BAYN_FORMAL_EXECUTABLE: formalExecutable,
    }

    // Dataflow acceleration: model-only conformance tests depend only on bayn-model (now built and read-only),
    // so they execute immediately alongside single-threaded bayn-export instead of waiting for export to finish.
    console.log(
      `Exporting the complete model with bayn-export while running ${conformance.modelOnly.length} model-only conformance suite(s)`,
    )
    const modelConformancePromise =
      conformance.modelOnly.length === 0
        ? Promise.resolve<PoolJobResult | null>(null)
        : tracker.run(
            'model-only conformance',
            [
              'bun',
              'test',
              `--parallel=${Math.min(conformanceParallel, conformance.modelOnly.length)}`,
              '--reporter=junit',
              `--reporter-outfile=${modelJunitPath}`,
              ...conformance.modelOnly,
            ],
            { cwd: projectDir, env: conformanceEnv },
          )

    const exportResult = await tracker.run(
      'bayn-export',
      [
        'bwrap',
        ...sandbox,
        '--',
        join(leanPrefix, 'bin', 'lake'),
        'env',
        join(projectDir, '.lake', 'build', 'bin', 'bayn-export'),
        scopeFile,
        ...modules,
      ],
      { cwd: projectDir, env, stdoutFile: exportFile },
    )
    if (exportResult.stderr !== '') process.stderr.write(exportResult.stderr)
    if (exportResult.exitCode !== 0) {
      tracker.killAll()
      await modelConformancePromise
      console.error(`bayn-export failed with exit code ${exportResult.exitCode}`)
      return exportResult.exitCode
    }
    console.log(`Exported complete model in ${exportResult.durationMs}ms`)

    const exportConformancePromise =
      conformance.postExport.length === 0
        ? Promise.resolve<PoolJobResult | null>(null)
        : tracker.run(
            'export conformance',
            ['bun', 'test', '--reporter=junit', `--reporter-outfile=${exportJunitPath}`, ...conformance.postExport],
            { cwd: projectDir, env: conformanceEnv },
          )

    // Schedule all six independent proof checkers through a dynamic bounded pool (default 3)
    // to eliminate the idle inter-wave barrier while keeping peak memory bounded to <=3 checkers.
    const kernelSpecs = buildKernelSpecs(leanPrefix, exportFile, nanodaConfigPath)
    const kernelsStartedAt = performance.now()
    const kernelResults = await runBoundedPool(kernelSpecs, kernelConcurrency, async (spec) => {
      console.log(`Running ${spec.name}`)
      const result = await tracker.run(spec.name, spec.cmd, { cwd: projectDir, env })
      console.log(`Finished ${spec.name} in ${result.durationMs}ms (exit ${result.exitCode})`)
      return result
    })
    const kernelsTotalMs = Math.round(performance.now() - kernelsStartedAt)
    console.log(
      `Finished all ${kernelResults.length} independent kernels (concurrency=${kernelConcurrency}) in ${kernelsTotalMs}ms`,
    )

    const [modelConformance, exportConformance] = await Promise.all([modelConformancePromise, exportConformancePromise])

    let status = 0
    for (const kernel of kernelResults) {
      if (kernel.stdout !== '') process.stdout.write(kernel.stdout)
      if (kernel.stderr !== '') process.stderr.write(kernel.stderr)
      if (kernel.exitCode !== 0) {
        console.error(`${kernel.name} failed`)
        status = 1
      }
    }

    const checkSuite = (
      result: PoolJobResult | null,
      junitPath: string,
      expectedFiles: readonly string[],
      label: string,
    ) => {
      if (result === null) return
      if (result.stdout !== '') process.stdout.write(result.stdout)
      if (result.stderr !== '') process.stderr.write(result.stderr)
      console.log(
        `Finished ${label} (${expectedFiles.length} file(s)) in ${result.durationMs}ms (exit ${result.exitCode})`,
      )
      if (result.exitCode !== 0) {
        status = 1
        return
      }
      try {
        verifyJunitReport(junitPath, { expectedFiles, minExecuted: expectedFiles.length, baseDir: projectDir })
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error))
        status = 1
      }
    }

    checkSuite(modelConformance, modelJunitPath, conformance.modelOnly, 'model-only conformance')
    checkSuite(exportConformance, exportJunitPath, conformance.postExport, 'export conformance')
    return status
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    tracker.killAll()
    rmSync(scratchDir, { recursive: true, force: true })
  }
}

type PostgresWorkerSpec = {
  readonly label: string
  readonly files: readonly string[]
  readonly pattern?: string
  readonly timeoutMs: number
}

const runIsolatedPostgresWorkers = async (
  adminUrl: URL,
  workers: readonly PostgresWorkerSpec[],
  options: { readonly cwd: string; readonly env: Record<string, string | undefined>; readonly maxConcurrency: number },
): Promise<number> => {
  const formalExecutable = options.env['BAYN_FORMAL_EXECUTABLE']
  if (formalExecutable === undefined || formalExecutable.trim() === '' || !existsSync(formalExecutable)) {
    console.error('BAYN_FORMAL_EXECUTABLE must point to the built Lean bayn-model executable')
    return 1
  }

  const runPrefix = `bayn_formal_${randomUUID().replaceAll('-', '').slice(0, 16)}_`
  const scratchDir = mkdtempSync(join(tmpdir(), 'bayn-formal-pg-'))
  const createdDatabases: string[] = []
  const admin = new SQL({ url: adminUrl.toString(), max: 1 })
  const tracker = createProcessTracker()

  const dbUrlFor = (name: string): string => {
    const clone = new URL(adminUrl)
    clone.pathname = `/${name}`
    return clone.toString()
  }

  const onSignal = () => {
    tracker.killAll()
    process.exit(1)
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)

  try {
    const workerJobs: Array<{
      readonly worker: PostgresWorkerSpec
      readonly dbName: string
      readonly junitPath: string
    }> = []

    for (let index = 0; index < workers.length; index += 1) {
      const worker = workers[index]
      if (worker === undefined) continue
      const dbName = `${runPrefix}${index}_test`
      await admin`CREATE DATABASE ${admin(dbName)} TEMPLATE template0`
      createdDatabases.push(dbName)
      workerJobs.push({
        worker,
        dbName,
        junitPath: join(scratchDir, `worker-${index}.xml`),
      })
    }

    const startedAt = performance.now()
    const results = await runBoundedPool(workerJobs, options.maxConcurrency, async ({ worker, dbName, junitPath }) => {
      const cmd = [
        'bun',
        'test',
        `--timeout=${worker.timeoutMs}`,
        '--reporter=junit',
        `--reporter-outfile=${junitPath}`,
        ...worker.files,
        ...(worker.pattern === undefined ? [] : ['--test-name-pattern', worker.pattern]),
      ]
      const workerEnv: Record<string, string | undefined> = {
        ...options.env,
        BAYN_TEST_POSTGRES_URL: dbUrlFor(dbName),
      }
      const result = await tracker.run(worker.label, cmd, { cwd: options.cwd, env: workerEnv })
      return { worker, junitPath, result }
    })

    let status = 0
    let totalTests = 0
    for (const { worker, junitPath, result } of results) {
      if (result.stdout !== '') process.stdout.write(result.stdout)
      if (result.stderr !== '') process.stderr.write(result.stderr)
      console.log(`Finished PG worker [${worker.label}] in ${result.durationMs}ms (exit ${result.exitCode})`)
      if (result.exitCode !== 0) {
        status = 1
        continue
      }
      try {
        const summary = verifyJunitReport(junitPath, {
          expectedFiles: worker.files,
          minExecuted: worker.files.length,
          baseDir: options.cwd,
          ...(worker.pattern === undefined ? {} : { filterPattern: worker.pattern }),
        })
        totalTests += summary.executed
      } catch (error) {
        console.error(
          `Worker [${worker.label}] JUnit verification failed: ${error instanceof Error ? error.message : String(error)}`,
        )
        status = 1
      }
    }
    console.log(
      `Completed ${results.length} isolated PG worker(s) (${totalTests} tests) in ${Math.round(performance.now() - startedAt)}ms`,
    )
    return status
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    tracker.killAll()
    for (const dbName of createdDatabases) {
      try {
        await admin`DROP DATABASE IF EXISTS ${admin(dbName)} WITH (FORCE)`
      } catch {
        // Best-effort cleanup of ephemeral shard DBs.
      }
    }
    await admin.close()
    rmSync(scratchDir, { recursive: true, force: true })
  }
}

export const runPostgresShards = async (options: {
  readonly file: string
  readonly pattern: string
  readonly timeoutMs?: number
  readonly maxConcurrency?: number
  readonly cwd?: string
  readonly env?: Record<string, string | undefined>
}): Promise<number> => {
  const cwd = resolve(options.cwd ?? process.cwd())
  const env: Record<string, string | undefined> = { ...process.env, ...options.env }
  const adminUrl = localPostgresTestUrl(env['BAYN_TEST_POSTGRES_URL'])
  const filePath = resolve(cwd, options.file)
  const source = readFileSync(filePath, 'utf8')
  const matchedNames = discoverStaticTestNames(source, options.pattern)
  const shards = buildCompleteShardPatterns(options.pattern, matchedNames)
  const timeoutMs = options.timeoutMs ?? 15_000
  const maxConcurrency = options.maxConcurrency ?? Math.min(shards.length, 4)

  const workers: PostgresWorkerSpec[] = shards.map((shard) => ({
    label: `${basename(filePath)} :: ${shard.label}`,
    files: [options.file],
    pattern: shard.pattern,
    timeoutMs,
  }))
  return runIsolatedPostgresWorkers(adminUrl, workers, { cwd, env, maxConcurrency })
}

export const runPostgresAdmission = async (options: {
  readonly systemFile: string
  readonly systemPattern: string
  readonly dbFiles: readonly string[]
  readonly timeoutMs?: number
  readonly maxConcurrency?: number
  readonly cwd?: string
  readonly env?: Record<string, string | undefined>
}): Promise<number> => {
  const cwd = resolve(options.cwd ?? process.cwd())
  const env: Record<string, string | undefined> = { ...process.env, ...options.env }
  const adminUrl = localPostgresTestUrl(env['BAYN_TEST_POSTGRES_URL'])
  const timeoutMs = options.timeoutMs ?? 15_000

  const systemPath = resolve(cwd, options.systemFile)
  const matchedNames = discoverStaticTestNames(readFileSync(systemPath, 'utf8'), options.systemPattern)
  const systemShards = buildCompleteShardPatterns(options.systemPattern, matchedNames)

  const workers: PostgresWorkerSpec[] = [
    ...systemShards.map((shard) => ({
      label: `${basename(systemPath)} :: ${shard.label}`,
      files: [options.systemFile],
      pattern: shard.pattern,
      timeoutMs,
    })),
    ...options.dbFiles.map((file) => ({
      label: basename(file),
      files: [file],
      timeoutMs,
    })),
  ]
  const maxConcurrency = options.maxConcurrency ?? Math.min(workers.length, 4)
  return runIsolatedPostgresWorkers(adminUrl, workers, { cwd, env, maxConcurrency })
}

export const runIsolatedFormalTypeScriptChecks = async (options: {
  readonly serviceDir: string
  readonly env?: Record<string, string | undefined>
}): Promise<number> => {
  const serviceDir = resolve(options.serviceDir)
  const env: Record<string, string | undefined> = { ...process.env, ...options.env }
  const tsgoResolver = Bun.spawnSync(['bun', 'node_modules/@effect/tsgo/dist/effect-tsgo.js', 'get-exe-path'], {
    cwd: serviceDir,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (tsgoResolver.exitCode !== 0) {
    process.stderr.write(new TextDecoder().decode(tsgoResolver.stderr))
    return tsgoResolver.exitCode
  }
  const formalTsc = new TextDecoder().decode(tsgoResolver.stdout).trim()
  chmodSync(formalTsc, 0o755)

  const tracker = createProcessTracker()
  const checks: readonly KernelSpec[] = [
    { name: 'effect-tsgo', cmd: [formalTsc, '--noEmit', '--project', 'formal/tsconfig.json'] },
    {
      name: 'oxfmt',
      cmd: [
        'bun',
        '../../node_modules/oxfmt/bin/oxfmt',
        '--check',
        'formal/conformance',
        'formal/verify-tla.ts',
        'formal/tsconfig.json',
      ],
    },
    {
      name: 'oxlint',
      cmd: [
        'bun',
        '../../node_modules/oxlint/bin/oxlint',
        '--config',
        '../../.oxlintrc.json',
        'formal/conformance',
        'formal/verify-tla.ts',
      ],
    },
  ]

  const startedAt = performance.now()
  const results = await runBoundedPool(checks, checks.length, async (check) =>
    tracker.run(check.name, check.cmd, { cwd: serviceDir, env }),
  )

  let status = 0
  for (const result of results) {
    if (result.stdout !== '') process.stdout.write(result.stdout)
    if (result.stderr !== '') process.stderr.write(result.stderr)
    if (result.exitCode !== 0) {
      console.error(`${result.name} failed with exit code ${result.exitCode}`)
      status = 1
    }
  }
  console.log(`Completed isolated formal TypeScript checks in ${Math.round(performance.now() - startedAt)}ms`)
  return status
}
