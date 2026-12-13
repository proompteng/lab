import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'

import { SQL } from 'bun'

export const EXPECTED_KERNEL_TOOLCHAIN = 'leanprover/lean4:v4.35.0'
export const DEFAULT_KERNEL_CONCURRENCY = 4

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
  readonly maxRssBytes?: number | null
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
// longest-processing-time-first from hosted CI measurements (lean4lean ~105s, lake check ~106s,
// leanchecker-paranoid ~104s, con-leche ~52s, con-ron ~34s, multi-threaded nanoda_bin ~43s) so
// single-threaded Rust checkers backfill slot 4 after export.test.ts and nanoda_bin runs last.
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
      return {
        name,
        exitCode,
        durationMs: Math.round(performance.now() - startedAt),
        maxRssBytes: proc.resourceUsage()?.maxRSS ?? null,
        stdout,
        stderr,
      }
    } finally {
      active.delete(proc)
    }
  }
  return { run, killAll }
}

const formatMaxRss = (bytes: number | null | undefined): string =>
  bytes === null || bytes === undefined ? '' : `, maxRSS ${Math.round(bytes / (1024 * 1024))}MiB`

export const runLeanFormalValidation = async (options: {
  readonly formalDir: string
  readonly env?: Record<string, string | undefined>
  readonly kernelConcurrency?: number
  readonly conformanceParallel?: number
  readonly withPostgres?: boolean
}): Promise<number> => {
  const env: Record<string, string | undefined> = { ...process.env, ...options.env }
  const leanEnv: Record<string, string | undefined> = { ...env }
  delete leanEnv['BAYN_TEST_POSTGRES_URL']
  delete leanEnv['POSTGRES_CONTAINER']
  delete leanEnv['BAYN_FORMAL_EXECUTABLE']
  if (process.platform !== 'linux') {
    console.error('Formal verification requires Linux with bubblewrap. Run this command in a Linux VM or container.')
    return 1
  }
  const pathEnv = leanEnv['PATH'] ?? ''
  for (const tool of ['lean', 'bun', 'bwrap', 'findmnt', 'git']) {
    if (Bun.which(tool, { PATH: pathEnv }) === null) {
      console.error(`Formal verification requires ${tool} on PATH.`)
      return 1
    }
  }

  const projectDir = resolve(options.formalDir)
  const repoRoot = resolve(projectDir, '../../..')
  const withPostgres = options.withPostgres === true
  const pgAdminUrl = withPostgres ? localPostgresTestUrl(env['BAYN_TEST_POSTGRES_URL']) : null
  const toolchain = readFileSync(join(projectDir, 'lean-toolchain'), 'utf8').trim()
  if (toolchain !== EXPECTED_KERNEL_TOOLCHAIN) {
    console.error('Review the parallel checker commands against the new Lake.CLI.Check before upgrading.')
    return 1
  }
  const expectedVersion = toolchain.replace(/^leanprover\/lean4:v/, '')
  const runSync = (cmd: readonly string[]) =>
    Bun.spawnSync([...cmd], { cwd: projectDir, env: leanEnv, stdout: 'pipe', stderr: 'pipe' })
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
  const kernelConcurrency =
    options.kernelConcurrency ?? parseKernelConcurrency(leanEnv['BAYN_FORMAL_KERNEL_CONCURRENCY'])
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
      { cwd: projectDir, env: leanEnv },
    )
    process.stdout.write(build.stdout)
    process.stderr.write(build.stderr)
    if (build.exitCode !== 0) return build.exitCode
    console.log(`Built bayn-model, bayn-export, and ${modules.length} modules in ${build.durationMs}ms`)

    const conformanceEnv = {
      ...leanEnv,
      BAYN_FORMAL_EXECUTABLE: join(projectDir, '.lake', 'build', 'bin', 'bayn-model'),
    }
    const modelParallel = Math.min(options.conformanceParallel ?? (withPostgres ? 1 : 2), conformance.modelOnly.length)
    console.log(
      `Exporting the complete model with bayn-export while running ${conformance.modelOnly.length} model-only conformance suite(s)${withPostgres ? ' and isolated PostgreSQL Lean checks' : ''}`,
    )
    const modelConformancePromise =
      conformance.modelOnly.length === 0
        ? Promise.resolve<PoolJobResult | null>(null)
        : tracker.run(
            'model-only conformance',
            [
              'bun',
              'test',
              `--parallel=${modelParallel}`,
              '--reporter=junit',
              `--reporter-outfile=${modelJunit}`,
              ...conformance.modelOnly,
            ],
            { cwd: projectDir, env: conformanceEnv },
          )

    const pgAbort = { aborted: false }
    const postgresPromise =
      pgAdminUrl === null
        ? Promise.resolve(null)
        : runFormalPostgresChecks({
            tracker,
            repoRoot,
            scratchDir,
            adminUrl: pgAdminUrl,
            conformanceEnv,
            abortRef: pgAbort,
          })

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
      { cwd: projectDir, env: leanEnv, stdoutFile: exportFile },
    )
    process.stderr.write(exported.stderr)
    if (exported.exitCode !== 0) {
      pgAbort.aborted = true
      tracker.killAll()
      await Promise.all([modelConformancePromise, postgresPromise])
      return exported.exitCode
    }
    console.log(`Exported complete model in ${exported.durationMs}ms${formatMaxRss(exported.maxRssBytes)}`)

    const drainStart = performance.now()
    const [modelConformance, pgOutcome] = await Promise.all([modelConformancePromise, postgresPromise])
    if (pgOutcome !== null) {
      console.log(
        `Completed ${pgOutcome.results.length} isolated PG task(s) in ${pgOutcome.durationMs}ms (post-export wait ${Math.round(performance.now() - drainStart)}ms)`,
      )
      if (pgOutcome.setupError !== null) {
        console.error(`Formal PostgreSQL setup failed: ${pgOutcome.setupError}`)
        return 1
      }
    }

    const kernelSpecs = buildKernelSpecs(leanPrefix, exportFile, nanodaConfig)
    const exportItem =
      conformance.postExport.length === 0
        ? []
        : [{ kind: 'conformance' as const, name: 'export conformance', files: conformance.postExport }]
    const postExportWork = [
      ...kernelSpecs.slice(0, 3).map((spec) => ({ kind: 'kernel' as const, spec })),
      ...exportItem,
      ...kernelSpecs.slice(3).map((spec) => ({ kind: 'kernel' as const, spec })),
    ]

    const postExportStart = performance.now()
    const postExportResults = await runBoundedPool(postExportWork, kernelConcurrency, async (item) => {
      if (item.kind === 'kernel') {
        console.log(`Running ${item.spec.name}`)
        const result = await tracker.run(item.spec.name, item.spec.cmd, { cwd: projectDir, env: leanEnv })
        console.log(
          `Finished ${item.spec.name} in ${result.durationMs}ms (exit ${result.exitCode}${formatMaxRss(result.maxRssBytes)})`,
        )
        return { kind: 'kernel' as const, result }
      }
      console.log(`Running ${item.name}`)
      const result = await tracker.run(
        item.name,
        ['bun', 'test', '--reporter=junit', `--reporter-outfile=${exportJunit}`, ...item.files],
        { cwd: projectDir, env: conformanceEnv },
      )
      console.log(
        `Finished ${item.name} in ${result.durationMs}ms (exit ${result.exitCode}${formatMaxRss(result.maxRssBytes)})`,
      )
      return { kind: 'conformance' as const, result }
    })
    const kernels = postExportResults.filter((entry) => entry.kind === 'kernel').map((entry) => entry.result)
    const exportConformance = postExportResults.find((entry) => entry.kind === 'conformance')?.result ?? null
    console.log(
      `Finished all ${kernels.length} independent kernels (concurrency=${kernelConcurrency}) in ${Math.round(performance.now() - postExportStart)}ms`,
    )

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
    if (pgOutcome !== null) {
      let pgExecuted = 0
      for (const { spec, junit, result } of pgOutcome.results) {
        process.stdout.write(result.stdout)
        process.stderr.write(result.stderr)
        console.log(`Finished PG task [${spec.label}] in ${result.durationMs}ms (exit ${result.exitCode})`)
        if (result.exitCode !== 0) {
          status = 1
          continue
        }
        try {
          pgExecuted += verifyJunitReport(
            junit,
            spec.pattern === undefined
              ? { expectedFiles: spec.files, minExecuted: spec.minExecuted, baseDir: repoRoot }
              : {
                  expectedFiles: spec.files,
                  minExecuted: spec.minExecuted,
                  baseDir: repoRoot,
                  filterPattern: spec.pattern,
                },
          ).executed
        } catch (error) {
          console.error(error instanceof Error ? error.message : String(error))
          status = 1
        }
      }
      console.log(`Verified ${pgOutcome.results.length} isolated PG task(s) (${pgExecuted} tests)`)
    }
    return status
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    tracker.killAll()
    rmSync(scratchDir, { recursive: true, force: true })
  }
}

async function runFormalPostgresChecks(options: {
  readonly tracker: ReturnType<typeof createProcessTracker>
  readonly repoRoot: string
  readonly scratchDir: string
  readonly adminUrl: URL
  readonly conformanceEnv: Record<string, string | undefined>
  readonly abortRef: { aborted: boolean }
}) {
  const startedAt = performance.now()
  const entryFile = 'services/bayn/src/db/entry-inference-postgres.integration.test.ts'
  const entryPattern = 'conform to Lean'
  const entryShards = buildCompleteShardPatterns(
    entryPattern,
    discoverStaticTestNames(readFileSync(resolve(options.repoRoot, entryFile), 'utf8'), entryPattern),
  )
  const systemFile = 'services/bayn/src/system-assessment/postgres.integration.test.ts'
  const systemPattern =
    'operational registration preserves capital|submission evidence certifies|mutation admission rejects ambient transactions'
  const admissionFiles = [
    'services/bayn/src/db/risk-clock-rejection.integration.test.ts',
    'services/bayn/src/db/candidate-observation-window.integration.test.ts',
  ] as const

  // Interleave entry-inference template-cloning shards with admission suites under max-2 concurrency
  // to avoid simultaneous CREATE DATABASE checkpoint stalls.
  const specs: {
    readonly label: string
    readonly files: readonly string[]
    readonly pattern?: string
    readonly minExecuted: number
  }[] = []
  const extras = [
    { label: basename(systemFile), files: [systemFile], pattern: systemPattern, minExecuted: 3 },
    { label: admissionFiles.map((f) => basename(f)).join(' + '), files: admissionFiles, minExecuted: 2 },
  ] as const
  for (let i = 0; i < Math.max(entryShards.length, extras.length); i += 1) {
    const shard = entryShards[i]
    if (shard !== undefined) {
      specs.push({
        label: `${basename(entryFile)} :: ${shard.label}`,
        files: [entryFile],
        pattern: shard.pattern,
        minExecuted: 1,
      })
    }
    const extra = extras[i]
    if (extra !== undefined) specs.push(extra)
  }

  const admin = new SQL({ url: options.adminUrl.toString(), max: 1 })
  const createdDbs: string[] = []
  try {
    const runPrefix = `bayn_formal_${randomUUID().replaceAll('-', '').slice(0, 16)}_`
    const jobs = []
    for (let index = 0; index < specs.length; index += 1) {
      if (options.abortRef.aborted) break
      const spec = specs[index]
      if (spec === undefined) continue
      const dbName = `${runPrefix}${index}_test`
      await admin`CREATE DATABASE ${admin(dbName)} TEMPLATE template0`
      createdDbs.push(dbName)
      const url = new URL(options.adminUrl)
      url.pathname = `/${dbName}`
      jobs.push({ spec, dbUrl: url.toString(), junit: join(options.scratchDir, `pg-${index}.xml`) })
    }
    if (options.abortRef.aborted || jobs.length === 0) {
      return { results: [], durationMs: Math.round(performance.now() - startedAt), setupError: null as string | null }
    }
    const raw = await runBoundedPool(jobs, Math.min(jobs.length, 2), async ({ spec, dbUrl, junit }) => {
      if (options.abortRef.aborted) return null
      const result = await options.tracker.run(
        spec.label,
        [
          'bun',
          'test',
          '--timeout=15000',
          '--reporter=junit',
          `--reporter-outfile=${junit}`,
          ...spec.files,
          ...(spec.pattern === undefined ? [] : ['--test-name-pattern', spec.pattern]),
        ],
        { cwd: options.repoRoot, env: { ...options.conformanceEnv, BAYN_TEST_POSTGRES_URL: dbUrl } },
      )
      return { spec, junit, result }
    })
    return {
      results: raw.filter((item): item is NonNullable<typeof item> => item !== null),
      durationMs: Math.round(performance.now() - startedAt),
      setupError: null as string | null,
    }
  } catch (error) {
    return {
      results: [],
      durationMs: Math.round(performance.now() - startedAt),
      setupError: error instanceof Error ? error.message : String(error),
    }
  } finally {
    for (const dbName of createdDbs) {
      try {
        await admin`DROP DATABASE IF EXISTS ${admin(dbName)} WITH (FORCE)`
      } catch {
        // Best-effort cleanup.
      }
    }
    try {
      await admin.close()
    } catch {
      // Best-effort cleanup.
    }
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
      withPostgres: args.includes('--with-postgres'),
    })
  } else {
    console.error('Usage: orchestrate-lean.ts verify:formal [--formal-dir <dir>] [--with-postgres]')
  }
  process.exit(code)
}
