import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { Result, Schema } from 'effect'

const formal = process.env['BAYN_FORMAL_EXECUTABLE'] === undefined ? describe.skip : describe
const directory = resolve(import.meta.dir, '..')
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
const run = (args: readonly string[], fixture?: string) => {
  const result = Bun.spawnSync({
    cmd: [...args],
    cwd: directory,
    env: {
      ...process.env,
      ...(fixture === undefined
        ? {}
        : { LEAN_PATH: [fixture, process.env['LEAN_PATH']].filter((path) => path !== undefined).join(delimiter) }),
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return {
    code: result.exitCode,
    output: new TextDecoder().decode(result.stdout),
    errors: new TextDecoder().decode(result.stderr),
  }
}
const success = (args: readonly string[], fixture?: string) => {
  const result = run(args, fixture)
  if (result.code !== 0) throw new Error(`${args.join(' ')} failed: ${result.errors}${result.output}`)
  return result.output
}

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
    const fixture = mkdtempSync(join(tmpdir(), 'bayn-export-scope-'))
    try {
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
        success(
          ['lake', 'env', 'lean', '-R', fixture, '-o', join(fixture, `${name}.olean`), join(fixture, `${name}.lean`)],
          fixture,
        )
      const manifest = join(fixture, 'scope.json')
      const exported = success(['lake', 'env', 'lean', '--run', 'Export.lean', manifest, 'ScopeOwned'], fixture)
      const scope = readScope(manifest)
      expect(scope.modules).toEqual(['ScopeOwned'])
      expect(scope.declarations.map((declaration) => declaration.name)).toContain('OutsideBayn.owned')
      expect(scope.declarations.some((declaration) => declaration.name.endsWith('.OutsideBayn.hidden'))).toBe(true)
      expect(scope.declarations.every((declaration) => declaration.module === 'ScopeOwned')).toBe(true)
      expect(exported).toContain('"needed"')
      expect(exported).not.toContain('"unrelatedForbidden"')
      const legacy = success(['lake', 'env', 'leanexport', 'ScopeOwned'], fixture)
      expect(legacy).toContain('"unrelatedForbidden"')
      const valid = join(fixture, 'valid.ndjson')
      const invalid = join(fixture, 'invalid.ndjson')
      writeFileSync(valid, exported)
      writeFileSync(
        invalid,
        success(['lake', 'env', 'lean', '--run', 'Export.lean', manifest, 'ScopeBadOwned'], fixture),
      )
      expect(readScope(manifest).declarations.some((declaration) => declaration.name === 'requiredForbidden')).toBe(
        true,
      )
      expect(run(['lake', 'env', 'lean', '--run', 'Export.lean', manifest], fixture).code).not.toBe(0)
      const unsafe = run(['lake', 'env', 'lean', '--run', 'Export.lean', manifest, 'ScopeUnsafeOwned'], fixture)
      expect(unsafe.code).not.toBe(0)
      expect(unsafe.errors + unsafe.output).toContain('Non-logical model declaration')
      if (process.platform === 'linux') {
        expect(run(['lake', 'check', '--from-export', valid, '--paranoid']).code).toBe(0)
        expect(run(['lake', 'check', '--from-export', invalid, '--paranoid']).code).not.toBe(0)
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true })
    }
  }, 60_000)
})
