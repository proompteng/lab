import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'

import { SQL } from 'bun'

export const EXPECTED_KERNEL_TOOLCHAIN = 'leanprover/lean4:v4.35.0'
export const DEFAULT_KERNEL_CONCURRENCY = 3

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

const BWRAP_BASE = [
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
] as const

const BWRAP_ISOLATION = [
  '--setenv',
  'HOME',
  '/tmp/home',
  '--setenv',
  'LEAN_ABORT_ON_PANIC',
  '1',
  '--unshare-all',
  '--die-with-parent',
  '--new-session',
] as const

export type KernelSpec = { readonly name: string; readonly cmd: readonly string[] }
export type PoolJobResult = {
  readonly name: string
  readonly exitCode: number
  readonly durationMs: number
  readonly stdout: string
  readonly stderr: string
}
export type TestShard = { readonly label: string; readonly pattern: string }

export const parseKernelConcurrency = (raw: string | undefined): number => {
  if (raw === undefined || raw.trim() === '') return DEFAULT_KERNEL_CONCURRENCY
  if (!/^[1-6]$/.test(raw.trim()))
    throw new Error(`BAYN_FORMAL_KERNEL_CONCURRENCY must be 1..6, got ${JSON.stringify(raw)}`)
  return Number(raw.trim())
}

export const buildSandboxArgs = (projectDir: string, leanPrefix: string, currentPath: string): readonly string[] => [
  ...BWRAP_BASE,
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
  ...BWRAP_ISOLATION,
  '--chdir',
  projectDir,
]

const kernelSandbox = (
  leanPrefix: string,
  exportFile: string,
  nanodaConfig: string,
  kernel: string,
  args: readonly string[],
) => [
  'bwrap',
  ...BWRAP_BASE,
  '--ro-bind',
  leanPrefix,
  leanPrefix,
  '--ro-bind',
  exportFile,
  '/tmp/bayn.ndjson',
  '--ro-bind',
  nanodaConfig,
  '/tmp/nanoda.json',
  ...BWRAP_ISOLATION,
  '--chdir',
  '/tmp',
  '--',
  join(leanPrefix, 'bin', kernel),
  ...args,
]

// Exact six independent Lean 4.35.0 checkers from services/bayn/formal/check-kernels.sh, ordered
// longest-processing-time-first from hosted CI measurements (lean4lean ~114s, lake check ~112s,
// leanchecker-paranoid ~90s, con-leche ~41s, con-ron ~19s, multi-threaded nanoda_bin ~16s) to
// eliminate the 3+3 wave barrier while keeping peak memory bounded to <=3 concurrent checkers.
export const buildKernelSpecs = (
  leanPrefix: string,
  exportFile: string,
  nanodaConfig: string,
): readonly KernelSpec[] => [
  {
    name: 'lean4lean',
    cmd: kernelSandbox(leanPrefix, exportFile, nanodaConfig, 'lean4lean', ['--import', '/tmp/bayn.ndjson']),
  },
  { name: 'Lean default + axiom check', cmd: [join(leanPrefix, 'bin', 'lake'), 'check', '--from-export', exportFile] },
  {
    name: 'leanchecker-paranoid',
    cmd: kernelSandbox(leanPrefix, exportFile, nanodaConfig, 'leanchecker-paranoid', [
      '--silent',
      '--from-export',
      '/tmp/bayn.ndjson',
    ]),
  },
  { name: 'con-leche', cmd: kernelSandbox(leanPrefix, exportFile, nanodaConfig, 'con-leche', ['/tmp/bayn.ndjson']) },
  { name: 'con-ron', cmd: kernelSandbox(leanPrefix, exportFile, nanodaConfig, 'con-ron', ['/tmp/bayn.ndjson']) },
  { name: 'nanoda_bin', cmd: kernelSandbox(leanPrefix, exportFile, nanodaConfig, 'nanoda_bin', ['/tmp/nanoda.json']) },
]

export const runBoundedPool = async <T, R>(
  items: readonly T[],
  maxConcurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<readonly R[]> => {
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) throw new Error(`Invalid concurrency: ${maxConcurrency}`)
  const results = Array.from<R>({ length: items.length })
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(maxConcurrency, items.length) }, async () => {
      while (next < items.length) {
        const index = next++
        const item = items[index]
        if (item !== undefined) results[index] = await worker(item, index)
      }
    }),
  )
  return results
}

export const partitionConformanceFiles = (formalDir: string) => {
  const conformanceDir = join(formalDir, 'conformance')
  const discovered = readdirSync(conformanceDir)
    .filter((entry) => entry.endsWith('.test.ts') && entry !== 'tla.test.ts')
    .sort((a, b) => a.localeCompare(b))
  for (const required of EXPECTED_LEAN_CONFORMANCE_FILES) {
    if (!discovered.includes(required)) throw new Error(`Missing required Lean conformance suite: ${required}`)
  }
  const knownModelOnly = new Set<string>(EXPECTED_LEAN_CONFORMANCE_FILES.filter((file) => file !== 'export.test.ts'))
  const modelOnly: string[] = []
  const postExport: string[] = []
  for (const file of discovered) {
    const fullPath = join(conformanceDir, file)
    if (knownModelOnly.has(file) && !EXPORT_DEPENDENCY_PATTERN.test(readFileSync(fullPath, 'utf8')))
      modelOnly.push(fullPath)
    else postExport.push(fullPath)
  }
  return { modelOnly, postExport }
}

const escapeRegex = (literal: string) => literal.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')

export const discoverStaticTestNames = (sourceText: string, pattern: string): readonly string[] => {
  const regex = new RegExp(pattern)
  const seen = new Set<string>()
  const names: string[] = []
  const callRe = /\b(?:test|it)(?:\.(?:skipIf|only|concurrent)\s*\([^)]*\))?\s*\(\s*(['"])((?:\\.|(?!\1)[^\\\n])+)\1/g
  for (const match of sourceText.matchAll(callRe)) {
    const raw = match[2]
    if (raw === undefined || /\\[^'"\\]/.test(raw)) continue
    const title = raw.replaceAll(/\\(['"\\])/g, '$1')
    if (regex.test(title) && !seen.has(title)) {
      seen.add(title)
      names.push(title)
    }
  }
  return names
}

// Disjoint shards whose union mathematically covers 100% of static, dynamic, and multiline tests matching `pattern`.
export const buildCompleteShardPatterns = (pattern: string, matchedNames: readonly string[]): readonly TestShard[] => {
  const regex = new RegExp(pattern)
  if (
    matchedNames.length < 2 ||
    matchedNames.some((name) => !regex.test(name)) ||
    matchedNames.some((a, i) => matchedNames.some((b, j) => i !== j && b.includes(a)))
  ) {
    return [{ label: 'all', pattern }]
  }
  const head = matchedNames.slice(0, -1)
  const tail = matchedNames[matchedNames.length - 1]
  if (tail === undefined) return [{ label: 'all', pattern }]
  const headSpecs = head.map((name) => ({ name, matcher: `${escapeRegex(name)}$` }))
  return [
    ...headSpecs.map(({ name, matcher }) => ({
      label: name,
      pattern: `^(?=[\\s\\S]*(?:${pattern}))[\\s\\S]*${matcher}`,
    })),
    {
      label: `${tail} (+ complement)`,
      pattern: `^(?![\\s\\S]*(?:${headSpecs.map(({ matcher }) => matcher).join('|')}))[\\s\\S]*(?:${pattern})`,
    },
  ]
}

const decodeXmlEntities = (value: string): string =>
  value.replaceAll(/&(?:#(\d+)|#x([0-9a-fA-F]+)|quot|apos|lt|gt|amp);/g, (entity, dec?: string, hex?: string) => {
    if (dec !== undefined) return String.fromCodePoint(Number.parseInt(dec, 10))
    if (hex !== undefined) return String.fromCodePoint(Number.parseInt(hex, 16))
    switch (entity) {
      case '&quot;':
        return '"'
      case '&apos;':
        return "'"
      case '&lt;':
        return '<'
      case '&gt;':
        return '>'
      default:
        return '&'
    }
  })

const readAttr = (tag: string, name: string): string | undefined => {
  const raw = new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1]
  return raw === undefined ? undefined : decodeXmlEntities(raw)
}

export const verifyJunitReport = (
  reportPath: string,
  options: {
    readonly expectedFiles?: readonly string[]
    readonly minExecuted?: number
    readonly baseDir?: string
    readonly filterPattern?: string
  },
): { readonly executed: number; readonly tests: number } => {
  if (!existsSync(reportPath)) throw new Error(`Missing JUnit report: ${reportPath}`)
  const xml = readFileSync(reportPath, 'utf8')
  const root = /<testsuites\b[^>]*>/.exec(xml)?.[0]
  if (root === undefined) throw new Error('Expected a Bun JUnit XML <testsuites> root element')
  const tests = Number(readAttr(root, 'tests') ?? 'NaN')
  const failures = Number(readAttr(root, 'failures') ?? '0')
  const errors = Number(readAttr(root, 'errors') ?? '0')
  const skipped = Number(readAttr(root, 'skipped') ?? '0')
  if (!Number.isInteger(tests) || failures > 0 || errors > 0 || /<(?:failure|error)\b/.test(xml)) {
    throw new Error(`JUnit report failed: tests=${tests} failures=${failures} errors=${errors} (${reportPath})`)
  }
  const filterRegex = options.filterPattern === undefined ? null : new RegExp(options.filterPattern)
  let skippedTags = 0
  for (const match of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    if (!/<skipped\b/.test(match[2] ?? '')) continue
    skippedTags += 1
    if (filterRegex === null) throw new Error(`JUnit report recorded skipped test(s) (${reportPath})`)
    const name = readAttr(match[1] ?? '', 'name') ?? ''
    const classname = readAttr(match[1] ?? '', 'classname') ?? ''
    const scopePath = classname === '' ? '' : classname.split(' > ').reverse().join(' ')
    const fullName = scopePath === '' ? name : `${scopePath} ${name}`
    if (filterRegex.test(fullName) || filterRegex.test(name)) {
      throw new Error(`Matched testcase was skipped instead of executed: ${fullName} (${reportPath})`)
    }
  }
  const totalSkipped = Math.max(skipped, skippedTags)
  if (filterRegex === null && totalSkipped > 0) throw new Error(`JUnit report recorded ${totalSkipped} skipped test(s)`)
  const executed = Math.max(0, tests - totalSkipped)
  if (executed < (options.minExecuted ?? 1))
    throw new Error(`JUnit executed ${executed} test(s), expected >=${options.minExecuted ?? 1}`)
  if (options.expectedFiles !== undefined && options.expectedFiles.length > 0) {
    const baseDir = options.baseDir ?? process.cwd()
    const reported = new Set(
      [...xml.matchAll(/<testsuite\b[^>]*>/g)]
        .map((match) => readAttr(match[0], 'file'))
        .filter((file): file is string => file !== undefined && file !== '')
        .map((file) => resolve(baseDir, file)),
    )
    for (const expected of options.expectedFiles) {
      const target = resolve(baseDir, expected)
      if (!reported.has(target))
        throw new Error(`Expected test file missing from JUnit report: ${relative(baseDir, target)}`)
    }
  }
  return { executed, tests }
}

export const localPostgresTestUrl = (value: string | undefined): URL => {
  if (value === undefined || value.trim() === '') throw new Error('BAYN_TEST_POSTGRES_URL must be set')
  const url = new URL(value)
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !url.pathname.endsWith('_test') ||
    url.searchParams.has('host') ||
    url.searchParams.has('dbname')
  ) {
    throw new Error('Formal PostgreSQL orchestration requires an isolated local _test database URL')
  }
  return url
}

const createProcessTracker = () => {
  const active = new Set<{ kill: (signal?: number | NodeJS.Signals) => void }>()
  const killAll = () => {
    for (const proc of active) {
      try {
        proc.kill('SIGTERM')
      } catch {
        // Already exited.
      }
    }
  }
  const run = async (
    name: string,
    cmd: readonly string[],
    opts: { readonly cwd: string; readonly env: Record<string, string | undefined>; readonly stdoutFile?: string },
  ): Promise<PoolJobResult> => {
    const startedAt = performance.now()
    const proc = Bun.spawn([...cmd], {
      cwd: opts.cwd,
      env: opts.env,
      stdin: 'ignore',
      stdout: opts.stdoutFile === undefined ? 'pipe' : Bun.file(opts.stdoutFile),
      stderr: 'pipe',
    })
    active.add(proc)
    try {
      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        typeof proc.stdout === 'object' ? new Response(proc.stdout).text() : Promise.resolve(''),
        new Response(proc.stderr).text(),
      ])
      return { name, exitCode, durationMs: Math.round(performance.now() - startedAt), stdout, stderr }
    } finally {
      active.delete(proc)
    }
  }
  return { run, killAll }
}

export const runLeanFormalValidation = async (options: {
  readonly formalDir: string
  readonly env?: Record<string, string | undefined>
  readonly kernelConcurrency?: number
  readonly conformanceParallel?: number
}): Promise<number> => {
  const env: Record<string, string | undefined> = { ...process.env, ...options.env }
  if (process.platform !== 'linux') {
    console.error('Formal verification requires Linux with bubblewrap. Run this command in a Linux VM or container.')
    return 1
  }
  const pathEnv = env['PATH'] ?? ''
  for (const tool of ['lean', 'bun', 'bwrap', 'findmnt', 'git']) {
    if (Bun.which(tool, { PATH: pathEnv }) === null) {
      console.error(`Formal verification requires ${tool} on PATH.`)
      return 1
    }
  }

  const projectDir = resolve(options.formalDir)
  const toolchain = readFileSync(join(projectDir, 'lean-toolchain'), 'utf8').trim()
  if (toolchain !== EXPECTED_KERNEL_TOOLCHAIN) {
    console.error('Review the parallel checker commands against the new Lake.CLI.Check before upgrading.')
    return 1
  }
  const expectedVersion = toolchain.replace(/^leanprover\/lean4:v/, '')
  const runSync = (cmd: readonly string[]) =>
    Bun.spawnSync([...cmd], { cwd: projectDir, env, stdout: 'pipe', stderr: 'pipe' })
  const versionRes = runSync(['lean', '--version'])
  if (
    versionRes.exitCode !== 0 ||
    !new TextDecoder().decode(versionRes.stdout).trim().startsWith(`Lean (version ${expectedVersion},`)
  ) {
    console.error(`Formal verification requires Lean ${expectedVersion} from lean-toolchain.`)
    return 1
  }
  const prefixRes = runSync(['lean', '--print-prefix'])
  if (prefixRes.exitCode !== 0) return 1
  const leanPrefix = new TextDecoder().decode(prefixRes.stdout).trim()

  const gitRes = runSync(['git', 'ls-files', '-z', '--', '*.lean', ':!:Export.lean'])
  const sources = gitRes.exitCode === 0 ? new TextDecoder().decode(gitRes.stdout).split('\0').filter(Boolean) : []
  if (sources.length === 0) {
    console.error('No tracked Lean model modules to verify.')
    return 1
  }
  const modules = sources.map((source) => source.replace(/\.lean$/, '').replaceAll('/', '.'))
  const targets = modules.map((module) => `+${module}`)
  const kernelConcurrency = options.kernelConcurrency ?? parseKernelConcurrency(env['BAYN_FORMAL_KERNEL_CONCURRENCY'])
  const conformance = partitionConformanceFiles(projectDir)

  mkdirSync(join(projectDir, '.lake'), { recursive: true })
  const scopeFile = join(projectDir, '.lake', 'bayn-proof-scope.json')
  rmSync(scopeFile, { force: true })

  const scratchDir = mkdtempSync(join(tmpdir(), 'bayn-formal-run-'))
  const exportFile = join(scratchDir, 'bayn-export.ndjson')
  const nanodaConfig = join(scratchDir, 'nanoda.json')
  const modelJunit = join(scratchDir, 'conformance-model.xml')
  const exportJunit = join(scratchDir, 'conformance-export.xml')
  writeFileSync(nanodaConfig, `${JSON.stringify(NANODA_CONFIG, null, 2)}\n`)

  const tracker = createProcessTracker()
  const onSignal = () => {
    tracker.killAll()
    rmSync(scratchDir, { recursive: true, force: true })
    process.exit(1)
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)

  try {
    const sandbox = buildSandboxArgs(projectDir, leanPrefix, pathEnv)
    const build = await tracker.run(
      'Lean sandboxed build',
      [
        'bwrap',
        ...sandbox,
        '--',
        'bash',
        '-euc',
        `lean_prefix="$1"; shift
for path in "$PWD" "$lean_prefix"; do
  options="$(findmnt --noheadings --output VFS-OPTIONS --target "$path")"
  if [[ ",$options," != *,ro,* ]]; then echo "Formal build sandbox requires a read-only mount for $path." >&2; exit 1; fi
done
exec "$lean_prefix/bin/lake" -q build bayn-model bayn-export "$@"`,
        'bash',
        leanPrefix,
        ...targets,
      ],
      { cwd: projectDir, env },
    )
    process.stdout.write(build.stdout)
    process.stderr.write(build.stderr)
    if (build.exitCode !== 0) return build.exitCode
    console.log(`Built bayn-model, bayn-export, and ${modules.length} modules in ${build.durationMs}ms`)

    const conformanceEnv = { ...env, BAYN_FORMAL_EXECUTABLE: join(projectDir, '.lake', 'build', 'bin', 'bayn-model') }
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
              `--parallel=${Math.min(options.conformanceParallel ?? 2, conformance.modelOnly.length)}`,
              '--reporter=junit',
              `--reporter-outfile=${modelJunit}`,
              ...conformance.modelOnly,
            ],
            { cwd: projectDir, env: conformanceEnv },
          )

    const exported = await tracker.run(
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
    process.stderr.write(exported.stderr)
    if (exported.exitCode !== 0) {
      tracker.killAll()
      await modelConformancePromise
      return exported.exitCode
    }
    console.log(`Exported complete model in ${exported.durationMs}ms`)

    const exportConformancePromise =
      conformance.postExport.length === 0
        ? Promise.resolve<PoolJobResult | null>(null)
        : tracker.run(
            'export conformance',
            ['bun', 'test', '--reporter=junit', `--reporter-outfile=${exportJunit}`, ...conformance.postExport],
            { cwd: projectDir, env: conformanceEnv },
          )

    const kernelsStart = performance.now()
    const kernels = await runBoundedPool(
      buildKernelSpecs(leanPrefix, exportFile, nanodaConfig),
      kernelConcurrency,
      async (spec) => {
        console.log(`Running ${spec.name}`)
        const result = await tracker.run(spec.name, spec.cmd, { cwd: projectDir, env })
        console.log(`Finished ${spec.name} in ${result.durationMs}ms (exit ${result.exitCode})`)
        return result
      },
    )
    console.log(
      `Finished all ${kernels.length} independent kernels (concurrency=${kernelConcurrency}) in ${Math.round(performance.now() - kernelsStart)}ms`,
    )

    const [modelConformance, exportConformance] = await Promise.all([modelConformancePromise, exportConformancePromise])
    let status = 0
    for (const kernel of kernels) {
      process.stdout.write(kernel.stdout)
      process.stderr.write(kernel.stderr)
      if (kernel.exitCode !== 0) {
        console.error(`${kernel.name} failed`)
        status = 1
      }
    }
    for (const [res, junit, files, label] of [
      [modelConformance, modelJunit, conformance.modelOnly, 'model-only conformance'],
      [exportConformance, exportJunit, conformance.postExport, 'export conformance'],
    ] as const) {
      if (res === null) continue
      process.stdout.write(res.stdout)
      process.stderr.write(res.stderr)
      console.log(`Finished ${label} (${files.length} file(s)) in ${res.durationMs}ms (exit ${res.exitCode})`)
      if (res.exitCode !== 0) {
        status = 1
        continue
      }
      try {
        verifyJunitReport(junit, { expectedFiles: files, minExecuted: files.length, baseDir: projectDir })
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error))
        status = 1
      }
    }
    return status
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    tracker.killAll()
    rmSync(scratchDir, { recursive: true, force: true })
  }
}

export const runPostgresShards = async (options: {
  readonly file: string
  readonly pattern: string
  readonly timeoutMs?: number
  readonly cwd?: string
  readonly env?: Record<string, string | undefined>
}): Promise<number> => {
  const cwd = resolve(options.cwd ?? process.cwd())
  const env: Record<string, string | undefined> = { ...process.env, ...options.env }
  const formalExecutable = env['BAYN_FORMAL_EXECUTABLE']
  if (formalExecutable === undefined || formalExecutable.trim() === '' || !existsSync(formalExecutable)) {
    console.error('BAYN_FORMAL_EXECUTABLE must point to the built Lean bayn-model executable')
    return 1
  }
  const adminUrl = localPostgresTestUrl(env['BAYN_TEST_POSTGRES_URL'])
  const filePath = resolve(cwd, options.file)
  const shards = buildCompleteShardPatterns(
    options.pattern,
    discoverStaticTestNames(readFileSync(filePath, 'utf8'), options.pattern),
  )
  const runPrefix = `bayn_formal_${randomUUID().replaceAll('-', '').slice(0, 16)}_`
  const scratchDir = mkdtempSync(join(tmpdir(), 'bayn-formal-pg-'))
  const admin = new SQL({ url: adminUrl.toString(), max: 1 })
  const tracker = createProcessTracker()
  const createdDbs: string[] = []
  const onSignal = () => {
    tracker.killAll()
    process.exit(1)
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)

  try {
    const jobs = []
    for (let index = 0; index < shards.length; index += 1) {
      const shard = shards[index]
      if (shard === undefined) continue
      const dbName = `${runPrefix}${index}_test`
      await admin`CREATE DATABASE ${admin(dbName)} TEMPLATE template0`
      createdDbs.push(dbName)
      const url = new URL(adminUrl)
      url.pathname = `/${dbName}`
      jobs.push({ shard, dbUrl: url.toString(), junit: join(scratchDir, `shard-${index}.xml`) })
    }
    const startedAt = performance.now()
    const results = await runBoundedPool(jobs, Math.min(jobs.length, 4), async ({ shard, dbUrl, junit }) => ({
      shard,
      junit,
      result: await tracker.run(
        `${basename(filePath)} :: ${shard.label}`,
        [
          'bun',
          'test',
          `--timeout=${options.timeoutMs ?? 15_000}`,
          '--reporter=junit',
          `--reporter-outfile=${junit}`,
          options.file,
          '--test-name-pattern',
          shard.pattern,
        ],
        { cwd, env: { ...env, BAYN_TEST_POSTGRES_URL: dbUrl } },
      ),
    }))
    let status = 0
    let executed = 0
    for (const { shard, junit, result } of results) {
      process.stdout.write(result.stdout)
      process.stderr.write(result.stderr)
      console.log(`Finished PG shard [${shard.label}] in ${result.durationMs}ms (exit ${result.exitCode})`)
      if (result.exitCode !== 0) {
        status = 1
        continue
      }
      try {
        executed += verifyJunitReport(junit, {
          expectedFiles: [options.file],
          minExecuted: 1,
          baseDir: cwd,
          filterPattern: shard.pattern,
        }).executed
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error))
        status = 1
      }
    }
    console.log(
      `Completed ${results.length} isolated PG shard(s) (${executed} tests) in ${Math.round(performance.now() - startedAt)}ms`,
    )
    return status
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    tracker.killAll()
    for (const dbName of createdDbs) {
      try {
        await admin`DROP DATABASE IF EXISTS ${admin(dbName)} WITH (FORCE)`
      } catch {
        // Best-effort cleanup.
      }
    }
    await admin.close()
    rmSync(scratchDir, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2)
  const flag = (name: string) => {
    const idx = args.indexOf(name)
    return idx === -1 ? undefined : args[idx + 1]
  }
  let code = 2
  if (command === 'verify:formal') {
    code = await runLeanFormalValidation({
      formalDir: flag('--formal-dir') ?? resolve(import.meta.dir, '../../formal'),
    })
  } else if (command === 'postgres-shards') {
    const file = flag('--file')
    const pattern = flag('--test-name-pattern')
    if (file === undefined || pattern === undefined) {
      console.error('Usage: orchestrate-lean.ts postgres-shards --file <path> --test-name-pattern <regex>')
    } else {
      code = await runPostgresShards({ file, pattern })
    }
  } else {
    console.error('Usage: orchestrate-lean.ts <verify:formal|postgres-shards> [...]')
  }
  process.exit(code)
}
