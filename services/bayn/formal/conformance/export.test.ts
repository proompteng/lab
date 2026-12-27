import { describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { Result, Schema } from 'effect'

const formal = process.env['BAYN_FORMAL_EXECUTABLE'] === undefined ? describe.skip : describe
const directory = resolve(import.meta.dir, '..')
const exporter = join(directory, '.lake/build/bin/bayn-export')
const LAKE_ENV_KEYS = [
  'PATH',
  'LEAN',
  'LEAN_SYSROOT',
  'LEAN_PATH',
  'LEAN_SRC_PATH',
  'LEAN_GITHASH',
  'LEAN_AR',
  'LEAN_CC',
  'LAKE',
  'LAKE_HOME',
  'ELAN',
  'ELAN_HOME',
  'ELAN_TOOLCHAIN',
  'LD_LIBRARY_PATH',
  'DYLD_LIBRARY_PATH',
] as const
const MAX_LAKE_ENV_BYTES = 65_536
const LakeEnvSchema = Schema.fromJsonString(Schema.Record(Schema.String, Schema.NullOr(Schema.String)))
const ScopeSchema = Schema.fromJsonString(
  Schema.Struct({
    modules: Schema.Array(Schema.String),
    declarations: Schema.Array(Schema.Struct({ name: Schema.String, module: Schema.String })),
    runtimeImplementations: Schema.Array(
      Schema.Struct({ name: Schema.String, module: Schema.String, safety: Schema.Literals(['partial', 'unsafe']) }),
    ),
  }),
)
const readScope = (path: string) =>
  Result.getOrThrow(Schema.decodeUnknownResult(ScopeSchema)(readFileSync(path, 'utf8')))
const run = (
  args: readonly string[],
  env: Record<string, string | undefined> = process.env,
  cwd: string = directory,
) => {
  const result = Bun.spawnSync({
    cmd: [...args],
    cwd,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return {
    code: result.exitCode,
    output: new TextDecoder().decode(result.stdout),
    errors: new TextDecoder().decode(result.stderr),
  }
}
const success = (
  args: readonly string[],
  env: Record<string, string | undefined> = process.env,
  cwd: string = directory,
) => {
  const result = run(args, env, cwd)
  if (result.code !== 0) throw new Error(`${args.join(' ')} failed: ${result.errors}${result.output}`)
  return result.output
}
const resolveLakeEnv = (
  fixture: string,
  baseEnv: Record<string, string | undefined> = process.env,
  cwd: string = directory,
) => {
  const marker = `BAYN_LAKE_ENV_${randomUUID()}`
  const leanPath = [fixture, baseEnv['LEAN_PATH']]
    .filter((path): path is string => path !== undefined && path !== '')
    .join(delimiter)
  const result = run(
    [
      'lake',
      'env',
      process.execPath,
      '-e',
      'const [m,k]=process.argv.slice(1),o={};for(const n of JSON.parse(k))o[n]=process.env[n]??null;process.stdout.write(`\\n${m}${JSON.stringify(o)}${m}\\n`)',
      marker,
      JSON.stringify(LAKE_ENV_KEYS),
    ],
    { ...baseEnv, LEAN_PATH: leanPath },
    cwd,
  )
  if (result.code !== 0) throw new Error(`lake env failed (exit ${result.code}): ${result.errors.trim()}`)
  const start = result.output.indexOf(marker)
  const payloadStart = start === -1 ? -1 : start + marker.length
  const end = payloadStart === -1 ? -1 : result.output.indexOf(marker, payloadStart)
  if (payloadStart === -1 || end === -1 || end - payloadStart > MAX_LAKE_ENV_BYTES)
    throw new Error('lake env produced missing or oversized toolchain environment output')
  const decoded = Schema.decodeUnknownResult(LakeEnvSchema)(result.output.slice(payloadStart, end))
  if (Result.isFailure(decoded)) throw new Error('lake env produced malformed toolchain environment output')
  const captured = decoded.success
  const resolved: Record<string, string | undefined> = { ...baseEnv }
  for (const key of LAKE_ENV_KEYS) {
    const value = captured[key]
    if (typeof value === 'string') resolved[key] = value
    else delete resolved[key]
  }
  return resolved
}

test('resolveLakeEnv captures toolchain and project paths in memory without leaking ambient env', () => {
  const root = mkdtempSync(join(tmpdir(), 'bayn lake env-'))
  try {
    const ambientBin = join(root, 'ambient bin')
    const toolchainBin = join(root, 'toolchain bin')
    const projectLib = join(root, 'project build lib')
    const fixture = join(root, 'fixture dir')
    const callsFile = join(root, 'lake-calls')
    for (const dir of [ambientBin, toolchainBin, projectLib, fixture]) mkdirSync(dir, { recursive: true })
    const script = (dir: string, name: string, body: string) =>
      writeFileSync(join(dir, name), `#!/usr/bin/env bash\nset -eu\n${body}\n`, { mode: 0o755 })
    script(ambientBin, 'lean', 'echo ambient-lean')
    script(toolchainBin, 'lean', 'echo "selected-lean:$LEAN_PATH:$1"')
    script(
      ambientBin,
      'lake',
      `echo call >> "${callsFile}"
if [[ "\${FAIL_LAKE:-0}" == 1 ]]; then
  echo "RAW_STDOUT_TOKEN=do-not-leak"
  echo "lake env failed" >&2
  exit 1
fi
[[ "$1" == env ]] || exit 2
shift
echo "info: loading lake workspace"
export PATH="${toolchainBin}${delimiter}$PATH"
export LEAN_PATH="${projectLib}${delimiter}$LEAN_PATH"
unset ELAN_TOOLCHAIN
exec "$@"`,
    )
    const baseEnv = {
      ...process.env,
      PATH: `${ambientBin}${delimiter}${process.env['PATH'] ?? ''}`,
      LEAN_PATH: '',
      ELAN_TOOLCHAIN: 'stale-toolchain',
    }
    const lakeEnv = resolveLakeEnv(fixture, baseEnv, root)
    expect(readdirSync(fixture)).toEqual([])
    expect(lakeEnv['ELAN_TOOLCHAIN']).toBeUndefined()
    expect(lakeEnv['LEAN_PATH']?.split(delimiter)).toEqual([projectLib, fixture])
    expect(success(['lean', 'arg with space'], lakeEnv, root).trim()).toBe(
      `selected-lean:${projectLib}${delimiter}${fixture}:arg with space`,
    )
    expect(readFileSync(callsFile, 'utf8').trim().split('\n')).toHaveLength(1)
    let failureMessage = ''
    try {
      resolveLakeEnv(fixture, { ...baseEnv, FAIL_LAKE: '1' }, root)
    } catch (error) {
      failureMessage = error instanceof Error ? error.message : String(error)
    }
    expect(failureMessage).toContain('lake env failed')
    expect(failureMessage).not.toContain('RAW_STDOUT_TOKEN')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the parallel checker waits for every sandbox and propagates each rejection', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'bayn-check-kernels-'))
  try {
    const bin = join(fixture, 'bin')
    mkdirSync(bin)
    const script = (name: string, body: string) =>
      writeFileSync(join(bin, name), `#!/usr/bin/env bash\nset -eu\n${body}\n`, { mode: 0o755 })
    script('lean', '[[ "$1" == --print-prefix ]] && echo "$FIXTURE"')
    script('lake', 'record lake "$@"')
    script(
      'bwrap',
      `[[ "$*" == *"--ro-bind $FIXTURE/proofs /tmp/bayn.ndjson"* ]]
[[ "$*" == *"--clearenv"* && "$*" == *"--unshare-all --die-with-parent --new-session"* ]]
while [[ "$1" != -- ]]; do
  if [[ "$1" == --ro-bind && "$3" == /tmp/nanoda.json ]]; then config="$2"; fi
  shift
done
shift
if [[ "$1" == */nanoda_bin ]]; then cp "$config" "$RUN/config"; fi
record "\${1##*/}" "\${@:2}"`,
    )
    script(
      'record',
      `echo "$*" > "$RUN/$1"
for _ in {1..100}; do
  if [[ -f "$RUN/lake" && -f "$RUN/leanchecker-paranoid" && -f "$RUN/lean4lean" ]]; then
    [[ "$1" != "$REJECT" ]]
    exit
  fi
  sleep 0.01
done
exit 2`,
    )
    const commands = {
      lake: `check --from-export ${fixture}/proofs`,
      'leanchecker-paranoid': '--silent --from-export /tmp/bayn.ndjson',
      lean4lean: '--import /tmp/bayn.ndjson',
      nanoda_bin: '/tmp/nanoda.json',
      'con-leche': '/tmp/bayn.ndjson',
      'con-ron': '/tmp/bayn.ndjson',
    }
    for (const reject of ['none', ...Object.keys(commands)]) {
      const output = join(fixture, reject)
      mkdirSync(output)
      const result = Bun.spawnSync(['bash', 'check-kernels.sh', join(fixture, 'proofs')], {
        cwd: directory,
        env: {
          ...process.env,
          PATH: `${bin}${delimiter}${process.env['PATH']}`,
          FIXTURE: fixture,
          RUN: output,
          REJECT: reject,
        },
      })
      expect(result.exitCode, `${reject}: ${result.stderr.toString()}`).toBe(reject === 'none' ? 0 : 1)
      for (const [name, args] of Object.entries(commands))
        expect(readFileSync(join(output, name), 'utf8').trim()).toBe(`${name} ${args}`)
      expect(JSON.parse(readFileSync(join(output, 'config'), 'utf8'))).toEqual({
        use_stdin: false,
        export_file_path: '/tmp/bayn.ndjson',
        permitted_axioms: ['propext', 'Classical.choice', 'Quot.sound'],
        unpermitted_axiom_hard_error: false,
        num_threads: 4,
        nat_extension: true,
        string_extension: true,
      })
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})

formal('complete owned Lean proof export', () => {
  test('the production scope contains every tracked model module and all statistical and execution roots', () => {
    const files = success(['git', 'ls-files', '-z', '--', '*.lean', ':!:Export.lean']).split('\0').filter(Boolean)
    const expected = files.map((path) => path.slice(0, -5).replaceAll('/', '.'))
    const scope = readScope(join(directory, '.lake/bayn-proof-scope.json'))
    expect(scope.modules).toEqual(expected)
    const names = new Set(scope.declarations.map((declaration) => declaration.name))
    for (const name of [
      'Bayn.profit_conservation',
      'Bayn.native_safety_known_violation_cannot_pass',
      'Bayn.conditional_radius_never_understates_variance',
      'Bayn.registered_expected_profit_bound',
      'Bayn.executable_radius_covers_registered_expected_profit',
      'Bayn.zero_width_point_support_has_no_strict_lower_bound_failure',
      'Bayn.betting_wealth_step_condExp_le',
      'Bayn.ville_anytime_valid_type_i_bound',
      'Bayn.ville_anytime_valid_alpha_bound',
      'Bayn.discretized_e_process_dominated_by_continuous',
      'Bayn.e_value_convex_mixture_valid',
      'Bayn.e_bh_fdr_control',
      'Bayn.stopped_supermartingale_valid_e_value',
      'Bayn.first_selection_witness_fdr',
      'Bayn.cohort_cumulative_fdp_le_sum',
      'Bayn.catoni_rational_factor_condExp_le',
      'Bayn.log_one_plus_quadratic_lower_bound',
      'Bayn.directed_quantization_sandwiches_exact',
      'Bayn.adjusted_peak_squared_bound',
      'Bayn.e_bh_normalized_witness_scale_invariant',
      'Bayn.cppi_drawdown_barrier_guarantees_survival',
      'Bayn.cppi_net_cost_reserved_survival',
      'Bayn.quadratic_log_growth_peak_at_kelly',
      'Bayn.half_kelly_achieves_three_quarters_growth',
      'Bayn.overbetting_past_double_kelly_is_negative',
      'Bayn.noise_area_breakouts_mutually_exclusive',
      'Bayn.noise_area_collar_within_bounds',
      'Bayn.noise_area_short_quantized_collar_bounds',
      'Bayn.noise_area_short_alpaca_quantized_collar_bounds',
      'Bayn.noise_area_long_alpaca_quantized_collar_bounds',
      'Bayn.reachable_oracle_subdollar_short_crossing',
      'Bayn.reachable_subdollar_long_crossing',
      'Bayn.accepted_close_strictly_reduces_exposure_without_flip',
      'Bayn.meta_allocation_conserves_capital',
      'Bayn.experiment_allocation_respects_aggregate_budget',
      'Bayn.signed_value_never_invents_equity',
      'Bayn.short_crypto_cannot_be_marked',
      'Bayn.resolved_short_bracket_requires_buy_exit_legs',
      'Bayn.evaluated_economics_requires_positive_observed_profit',
      'Bayn.supported_series_contains_every_observation',
      'Bayn.mismatched_calendar_cannot_reconcile',
      'Bayn.bestMomentum',
      'Bayn.expenseCoverage',
      'Bayn.latestBatchCompletion',
      'Bayn.latestCompatibleEntryWindow',
      'Bayn.sampleWindow',
      'Bayn.tariffCoveredUntil',
      'Bayn.weightedAllocationsAux',
      'Bayn.v59_unreadable_chart_always_rejects',
      'Bayn.v59_red_flag_always_rejects',
      'Bayn.v59_admitted_requires_tier_floor',
      'Bayn.v59_f1_zero_orphan_hedges',
      'Bayn.v59_f3_exact_pairing_bounds',
      'Bayn.v59_unhedged_f1_respects_half_equity_cap',
      'Bayn.v59_rolling_respects_flatten_margin',
      'Bayn.v59_half_day_210_rejects_175_and_above',
      'Bayn.v59_grace_favorable_long_always_admitted',
      'Bayn.v59_grace_favorable_short_always_admitted',
      'evaluate',
      'main',
    ])
      expect(names.has(name)).toBe(true)
    expect(scope.declarations.every((declaration) => scope.modules.includes(declaration.module))).toBe(true)
    expect(
      scope.runtimeImplementations.some((implementation) => implementation.name === 'Bayn.bestMomentum._unsafe_rec'),
    ).toBe(true)
    expect(scope.declarations.some((declaration) => declaration.name === 'Bayn.bestMomentum._unsafe_rec')).toBe(false)
  })

  test('module ownership includes foreign namespaces and unused private proofs, with full used dependencies', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'bayn export scope-'))
    try {
      const lakeEnv = resolveLakeEnv(fixture)
      const expectedVersion = readFileSync(join(directory, 'lean-toolchain'), 'utf8')
        .trim()
        .replace(/^leanprover\/lean4:v/, '')
      expect(success(['lean', '--version'], lakeEnv)).toContain(`Lean (version ${expectedVersion},`)
      const projectImport = join(fixture, 'ScopeProjectImport.lean')
      writeFileSync(projectImport, 'import Bayn.TradingScope\n#check Bayn.crypto_entry_is_disabled\n')
      expect(success(['lean', projectImport], lakeEnv)).toContain('Bayn.crypto_entry_is_disabled')
      writeFileSync(
        join(fixture, 'ScopeDependency.lean'),
        'module\npublic section\nnamespace Dependency\ntheorem needed : True := True.intro\naxiom unrelatedForbidden : False\nend Dependency\n',
      )
      writeFileSync(
        join(fixture, 'ScopeOwned.lean'),
        'module\npublic import ScopeDependency\npublic section\nnamespace OutsideBayn\ntheorem owned : True := Dependency.needed\nprivate theorem hidden : True := True.intro\nend OutsideBayn\n',
      )
      writeFileSync(
        join(fixture, 'ScopeBadOwned.lean'),
        'axiom requiredForbidden : False\ntheorem invalidOwnedProof : False := requiredForbidden\n',
      )
      writeFileSync(
        join(fixture, 'ScopeUnsafeOwned.lean'),
        'unsafe def uncheckable : Nat := 0\ntheorem stillFine : True := True.intro\n',
      )
      for (const name of ['ScopeDependency', 'ScopeOwned', 'ScopeBadOwned', 'ScopeUnsafeOwned'])
        success(['lean', '-R', fixture, '-o', join(fixture, `${name}.olean`), join(fixture, `${name}.lean`)], lakeEnv)
      const manifest = join(fixture, 'scope.json')
      const exported = success([exporter, manifest, 'ScopeOwned'], lakeEnv)
      const scope = readScope(manifest)
      expect(exported).toBe(success(['lean', '--run', 'Export.lean', manifest, 'ScopeOwned'], lakeEnv))
      expect(readScope(manifest)).toEqual(scope)
      expect(scope.modules).toEqual(['ScopeOwned'])
      expect(scope.declarations.map((declaration) => declaration.name)).toContain('OutsideBayn.owned')
      expect(scope.declarations.some((declaration) => declaration.name.endsWith('.OutsideBayn.hidden'))).toBe(true)
      expect(scope.declarations.every((declaration) => declaration.module === 'ScopeOwned')).toBe(true)
      expect(exported).toContain('"needed"')
      expect(exported).not.toContain('"unrelatedForbidden"')
      const legacy = success(['leanexport', 'ScopeOwned'], lakeEnv)
      expect(legacy).toContain('"unrelatedForbidden"')
      const valid = join(fixture, 'valid.ndjson')
      const invalid = join(fixture, 'invalid.ndjson')
      writeFileSync(valid, exported)
      writeFileSync(invalid, success([exporter, manifest, 'ScopeBadOwned'], lakeEnv))
      expect(readScope(manifest).declarations.some((declaration) => declaration.name === 'requiredForbidden')).toBe(
        true,
      )
      expect(run([exporter, manifest], lakeEnv).code).not.toBe(0)
      const unsafe = run([exporter, manifest, 'ScopeUnsafeOwned'], lakeEnv)
      expect(unsafe.code).not.toBe(0)
      expect(unsafe.errors + unsafe.output).toContain('Non-logical model declaration')
      if (process.platform === 'linux') {
        const paranoidValid = run(['lake', 'check', '--from-export', valid, '--paranoid'], lakeEnv)
        expect(paranoidValid.code, paranoidValid.errors + paranoidValid.output).toBe(0)
        expect(run(['lake', 'check', '--from-export', invalid, '--paranoid'], lakeEnv).code).not.toBe(0)
        const parallelValid = run(['bash', 'check-kernels.sh', valid], lakeEnv)
        expect(parallelValid.code, parallelValid.errors + parallelValid.output).toBe(0)
        expect(run(['bash', 'check-kernels.sh', invalid], lakeEnv).code).not.toBe(0)
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true })
    }
  }, 60_000)
})
