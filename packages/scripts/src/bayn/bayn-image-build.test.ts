import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../../', import.meta.url))
const baynNix = readFileSync(join(root, 'nix/images/bayn.nix'), 'utf8')
const runtimeRootNix = readFileSync(join(root, 'nix/images/bayn-runtime-root.nix'), 'utf8')
const verifierScript = readFileSync(join(root, 'services/bayn/scripts/verify-bundle-closure.mjs'), 'utf8')
const directories: string[] = []

const scratch = () => {
  const path = mkdtempSync(join(tmpdir(), 'bayn-image-build-'))
  directories.push(path)
  return path
}

afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
})

const extractBuildScriptTemplate = (): string => {
  const match = baynNix.match(/  buildCommands = \[\n    ''\n([\s\S]*?)\n    ''\n  \];/)
  if (!match?.[1]) throw new Error('Could not locate bayn.nix buildCommands script block')
  return match[1]
}

const renderBaynBuildScript = (
  research: boolean,
  paths: {
    nodejs: string
    frozenSource: string
    frozenDependencies: string
    repoRevision: string
    strategyName: string
    strategyBehaviorHash: string
    strategyParameterHash: string
    strategyProtocolHash: string
    executionRiskPolicyHash: string
  },
): string => {
  const bundled = research
    ? 'src/restate/restate-research-server.ts src/forward-performance-command.ts src/forward-performance-verification-worker.ts tools/multi-account-daily-sleeves/restate-daily-sleeves-server.ts'
    : 'src/index.ts src/restate/restate-execution-server.ts src/restate/restate-execution-activate.ts src/market-data/streaming/market-projection-worker.ts src/decision-construction-worker.ts src/forward-performance-command.ts src/forward-performance-verification-worker.ts'
  const helpCommands = research
    ? 'backtest-command research-command system-assessment-command jev-evaluation-command frozen-control-command control-study-command bayn-daily-scorecard'
    : 'backtest-command control-opening-command valkey-command'
  let script = extractBuildScriptTemplate()
  script = script.replace(/\$\{lib\.optionalString research ''\n([\s\S]*?)\n        ''\}/g, (_m, body: string) =>
    research ? body : '',
  )
  script = script.replace(
    /\$\{lib\.optionalString research "\\"\$bayn_build_logs\/frozen-control\.log\\""\}/g,
    research ? '"$bayn_build_logs/frozen-control.log"' : '',
  )
  script = script.replace(
    /\$\{if research then ''\n([\s\S]*?)\n        '' else ''\n([\s\S]*?)\n        ''\}/g,
    (_m, ifResearch: string, ifTrading: string) => (research ? ifResearch : ifTrading),
  )
  script = script
    .replaceAll('${nodejs}', paths.nodejs)
    .replaceAll('${lib.concatStringsSep " " bundledEntrypoints}', bundled)
    .replaceAll('${lib.concatStringsSep " " helpCommands}', helpCommands)
    .replaceAll('${buildDefines}', `--define __BAYN_BUILD_SOURCE_REVISION__='"${paths.repoRevision}"'`)
    .replaceAll('${frozenControl.source}', paths.frozenSource)
    .replaceAll('${frozenControl.dependencies}', paths.frozenDependencies)
    .replaceAll('${lib.escapeShellArg repoRevision}', `'${paths.repoRevision}'`)
    .replaceAll('${lib.escapeShellArg strategyName}', `'${paths.strategyName}'`)
    .replaceAll('${lib.escapeShellArg strategyBehaviorHash}', `'${paths.strategyBehaviorHash}'`)
    .replaceAll('${lib.escapeShellArg strategyParameterHash}', `'${paths.strategyParameterHash}'`)
    .replaceAll('${lib.escapeShellArg strategyProtocolHash}', `'${paths.strategyProtocolHash}'`)
    .replaceAll('${lib.escapeShellArg executionRiskPolicyHash}', `'${paths.executionRiskPolicyHash}'`)
    .replaceAll("''${", '${')

  // Reject any leftover unexpanded Nix interpolation markers.
  if (/\$\{(?:lib\.|nodejs|frozenControl|buildDefines)/.test(script)) {
    throw new Error(`Unexpanded Nix interpolation remained in rendered build script:\n${script}`)
  }
  return `set -eo pipefail\n${script}\n`
}

const makeFixture = (research: boolean) => {
  const dir = scratch()
  const bin = join(dir, 'bin')
  const work = join(dir, 'work')
  const tmp = join(dir, 'tmp')
  const frozenSource = join(dir, 'nix-store-frozen-source')
  const frozenDependencies = join(dir, 'nix-store-frozen-deps')
  const calls = join(dir, 'calls.log')
  for (const path of [
    bin,
    join(work, 'node_modules/.bun/@effect+tsgo-test/lib'),
    join(work, 'services/bayn/scripts'),
    tmp,
    join(frozenSource, 'services/bayn'),
    join(frozenDependencies, 'services/bayn/node_modules'),
    join(frozenDependencies, 'node_modules/.bun'),
  ]) {
    mkdirSync(path, { recursive: true })
  }
  writeFileSync(join(work, 'services/bayn/scripts/verify-bundle-closure.mjs'), verifierScript)
  writeFileSync(join(work, 'node_modules/.bun/@effect+tsgo-test/lib/tsc'), '#!/bin/sh\nexit 0\n')
  writeFileSync(join(frozenDependencies, 'services/bayn/node_modules/marker.txt'), 'pinned\n')
  writeFileSync(calls, '')

  const revision = 'a'.repeat(40)
  const constants = {
    nodejs: dir,
    frozenSource,
    frozenDependencies,
    repoRevision: revision,
    strategyName: 'jev',
    strategyBehaviorHash: 'b'.repeat(64),
    strategyParameterHash: 'c'.repeat(64),
    strategyProtocolHash: 'd'.repeat(64),
    executionRiskPolicyHash: 'e'.repeat(64),
  }

  writeFileSync(
    join(bin, 'bun'),
    `#!/usr/bin/env bash
set -euo pipefail
printf 'bun %s\\n' "$*" >> "$BAYN_TEST_CALLS"
if [[ "$*" == *"run tsc:all"* ]]; then
  [[ "\${BAYN_FAIL_STEP:-}" != tsc:all ]] || { echo "synthetic tsc:all failure" >&2; exit 11; }
  exit 0
fi
if [[ "$*" == *"run tsc:production"* ]]; then
  [[ "\${BAYN_FAIL_STEP:-}" != tsc:production ]] || { echo "synthetic tsc:production failure" >&2; exit 12; }
  exit 0
fi
if [[ "$*" == *"run test:production-runtime"* ]]; then
  [[ "\${BAYN_FAIL_STEP:-}" != production-runtime ]] || { echo "synthetic production-runtime failure" >&2; exit 13; }
  exit 0
fi
if [[ "$*" == *" build "* ]]; then
  [[ "\${BAYN_FAIL_STEP:-}" != bun-build ]] || { echo "synthetic bun-build failure" >&2; exit 14; }
  mkdir -p services/bayn/dist
  if [[ "$*" == *"src/verify-build-contract.ts"* ]]; then
    printf '// %s %s %s %s %s %s\\n' '${revision}' '${constants.strategyName}' '${constants.strategyBehaviorHash}' '${constants.strategyParameterHash}' '${constants.strategyProtocolHash}' '${constants.executionRiskPolicyHash}' > services/bayn/dist/verify-build-contract.js
    exit 0
  fi
  printf '// shared chunk %s %s %s\\n' '${revision}' '${constants.strategyBehaviorHash}' '${constants.strategyParameterHash}' > services/bayn/dist/chunk-shared-abc123.js
  if [[ "\${BAYN_FAIL_STEP:-}" == "chunk-missing-hash" ]]; then
    printf '// shared chunk without expected hashes\\n' > services/bayn/dist/chunk-shared-abc123.js
  fi
  if [[ "\${BAYN_FAIL_STEP:-}" == "chunk-bad-worker-url" ]]; then
    printf '// %s %s %s\\nnew Worker(new URL("./missing-worker.js", import.meta.url));\\n' '${revision}' '${constants.strategyBehaviorHash}' '${constants.strategyParameterHash}' > services/bayn/dist/chunk-shared-abc123.js
  fi
  if [[ "\${BAYN_FAIL_STEP:-}" == "chunk-bad-ternary-worker-url" ]]; then
    printf '// %s %s %s\\nnew Worker(new URL(import.meta.url.endsWith(".ts") ? "../missing-worker.ts" : "./missing-worker.js", import.meta.url));\\n' '${revision}' '${constants.strategyBehaviorHash}' '${constants.strategyParameterHash}' > services/bayn/dist/chunk-shared-abc123.js
  fi
  if [[ "\${BAYN_FAIL_STEP:-}" == "chunk-good-worker-url" ]]; then
    printf '// %s %s %s\\nnew Worker(new URL(import.meta.url.endsWith(".ts") ? "./decision-construction-worker.ts" : "./decision-construction-worker.js", import.meta.url));\\n' '${revision}' '${constants.strategyBehaviorHash}' '${constants.strategyParameterHash}' > services/bayn/dist/chunk-shared-abc123.js
  fi
  if [[ "\${BAYN_FAIL_STEP:-}" == "chunk-missing-dynamic" ]]; then
    printf '// %s %s %s\\nconst load = () => import("./chunk-Undici-yhthtdnp.js");\\n' '${revision}' '${constants.strategyBehaviorHash}' '${constants.strategyParameterHash}' > services/bayn/dist/chunk-shared-abc123.js
  fi
  if [[ "\${BAYN_FAIL_STEP:-}" == "worker-smoke-crash" ]]; then
    printf '// %s %s %s\\nthrow new Error("synthetic worker startup crash");\\n' '${revision}' '${constants.strategyBehaviorHash}' '${constants.strategyParameterHash}' > services/bayn/dist/chunk-shared-abc123.js
  fi
  for name in index restate-execution-server restate-execution-activate market-projection-worker decision-construction-worker forward-performance-command forward-performance-verification-worker control-opening-command valkey-command restate-research-server restate-daily-sleeves-server research-command system-assessment-command jev-evaluation-command bayn-daily-scorecard; do
    if [[ "\${BAYN_FAIL_STEP:-}" == "chunk-missing-file" && "$name" == "index" ]]; then
      printf 'import "./chunk-missing-deadbeef.js";\\n' > "services/bayn/dist/\${name}.js"
    elif [[ "\${BAYN_FAIL_STEP:-}" == "chunk-nested-escape" && "$name" == "index" ]]; then
      printf 'import "./chunks/nested-abc123.js";\\n' > "services/bayn/dist/\${name}.js"
    else
      printf 'import "./chunk-shared-abc123.js";\\n' > "services/bayn/dist/\${name}.js"
    fi
  done
  exit 0
fi
if [[ "$*" == *"record-jev-compiler-dependencies.ts"* ]]; then
  [[ "\${BAYN_FAIL_STEP:-}" != jev-deps ]] || { echo "synthetic jev-deps failure" >&2; exit 15; }
  mkdir -p services/bayn/dist
  for name in backtest-command control-study-command; do
    printf '// %s\\n' '${revision}' > "services/bayn/dist/\${name}.js"
  done
  printf '{}' > services/bayn/dist/jev-compiler-dependencies.json
  exit 0
fi
if [[ "$*" == *"compile-frozen-control.ts"* ]]; then
  [[ "\${BAYN_FAIL_STEP:-}" != frozen-control ]] || { echo "synthetic frozen-control failure" >&2; exit 16; }
  deps_arg=""
  while [[ "$#" -gt 0 ]]; do
    if [[ "$1" == "--dependencies" ]]; then deps_arg="$2"; shift 2; continue; fi
    shift
  done
  if [[ "$deps_arg" == "${frozenDependencies}"* ]]; then
    echo "frozen dependencies leaked direct store path: $deps_arg" >&2
    exit 99
  fi
  test -f "$deps_arg/node_modules/marker.txt"
  printf '// %s\\n' '${revision}' > services/bayn/dist/frozen-control-command.js
  printf '{}' > services/bayn/dist/frozen-control-compiler.json
  exit 0
fi
echo "unexpected bun args: $*" >&2
exit 2
`,
    { mode: 0o755 },
  )

  writeFileSync(
    join(bin, 'node'),
    `#!/usr/bin/env bash
set -euo pipefail
printf 'node %s\\n' "$*" >> "$BAYN_TEST_CALLS"
if [[ "$1" == "services/bayn/dist/verify-build-contract.js" ]]; then
  [[ "\${BAYN_FAIL_STEP:-}" != verify-build-contract ]] || { echo "synthetic build-contract failure" >&2; exit 17; }
  exit 0
fi
if [[ "$1" == "--check" ]]; then
  test -f "$2"
  exit 0
fi
if [[ "$2" == "--help" ]]; then
  test -f "$1"
  if [[ "\${BAYN_FAIL_STEP:-}" == "help:\${1##*/}" ]]; then
    echo "synthetic help failure: $1" >&2
    exit 18
  fi
  exit 0
fi
if [[ "$1" == "services/bayn/scripts/verify-bundle-closure.mjs" ]]; then
  exec '${process.execPath}' "$@"
fi
echo "unexpected node args: $*" >&2
exit 2
`,
    { mode: 0o755 },
  )

  const script = renderBaynBuildScript(research, constants)
  const scriptPath = join(dir, 'build.sh')
  writeFileSync(scriptPath, script)

  const execute = (failStep?: string) => {
    const result = Bun.spawnSync(['bash', scriptPath], {
      cwd: work,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        TMPDIR: tmp,
        BAYN_TEST_CALLS: calls,
        ...(failStep ? { BAYN_FAIL_STEP: failStep } : {}),
      },
    })
    return {
      code: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
      calls: readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean),
    }
  }

  return { scriptPath, tmp, frozenDependencies, execute }
}

test.each([false, true])(
  'bayn.nix rendered build script passes bash -n and executes cleanly (research=%s)',
  (research) => {
    const fixture = makeFixture(research)
    const syntax = Bun.spawnSync(['bash', '-n', fixture.scriptPath])
    expect(syntax.exitCode, syntax.stderr.toString()).toBe(0)

    const result = fixture.execute()
    expect(result.code, result.stderr + result.stdout).toBe(0)
    expect(result.calls.some((call) => call.includes('run tsc:all'))).toBe(true)
    expect(result.calls.some((call) => call.includes('run tsc:production'))).toBe(true)
    expect(result.calls.some((call) => call.includes('run test:production-runtime'))).toBe(true)
    expect(result.calls.some((call) => call.includes('--splitting') && call.includes('chunk-[name]-[hash].js'))).toBe(
      true,
    )
    expect(result.calls.some((call) => call.includes('verify-bundle-closure.mjs'))).toBe(true)
    expect(
      result.calls.some((call) =>
        call.includes('--smoke-worker services/bayn/dist/forward-performance-verification-worker.js'),
      ),
    ).toBe(true)
    expect(
      result.calls.some((call) => call.includes('--smoke-worker services/bayn/dist/decision-construction-worker.js')),
    ).toBe(!research)
    expect(result.calls.some((call) => call.includes('src/verify-build-contract.ts'))).toBe(true)
    expect(
      result.calls.some((call) => call.includes('src/verify-build-contract.ts') && !call.includes('--splitting')),
    ).toBe(true)
    expect(result.calls.some((call) => call.includes('record-jev-compiler-dependencies.ts'))).toBe(true)
    expect(result.calls.some((call) => call.includes('verify-build-contract.js'))).toBe(true)
    expect(result.calls.some((call) => call.includes('compile-frozen-control.ts'))).toBe(research)
    if (research) {
      const frozenCall = result.calls.find((call) => call.includes('compile-frozen-control.ts'))
      expect(frozenCall).toContain(`--dependencies ${fixture.tmp}/frozen-control-deps/services/bayn`)
      expect(frozenCall).not.toContain(`--dependencies ${fixture.frozenDependencies}`)
    }
  },
)

test.each([
  'tsc:all',
  'tsc:production',
  'production-runtime',
  'bun-build',
  'jev-deps',
  'frozen-control',
  'verify-build-contract',
  'help:bayn-daily-scorecard.js',
])('bayn.nix parallel build fails closed when %s fails', (step) => {
  const fixture = makeFixture(true)
  const result = fixture.execute(step)
  expect(result.code).not.toBe(0)
  expect(result.stderr + result.stdout).toContain('synthetic')
})

test('bayn.nix and bayn-runtime-root.nix forbid retaining frozenControl.dependencies in the runtime closure', () => {
  expect(baynNix).toContain('disallowedReferences = lib.optionals research [\n      frozenControl.dependencies\n    ];')
  expect(runtimeRootNix).toContain('disallowedReferences ? [ ],')
  expect(runtimeRootNix).toContain(
    'lib.optionalAttrs (disallowedReferences != [ ]) {\n  inherit disallowedReferences;\n}',
  )
})

test('bayn-runtime-root.nix filters non-shipped research and colab paths while keeping jaggedness.json and its ancestors', () => {
  expect(runtimeRootNix).toContain(
    'researchTypecheckAsset = "services/bayn/research/src/bayn_research/jev/jaggedness.json";',
  )
  expect(runtimeRootNix).toContain('!(isUnder "services/bayn/colab" rel)')
  expect(runtimeRootNix).toContain('(!(isUnder "services/bayn/research" rel) || isResearchTypecheckPath rel type)')

  const researchAsset = 'services/bayn/research/src/bayn_research/jev/jaggedness.json'
  const isUnder = (prefix: string, rel: string) => rel === prefix || rel.startsWith(`${prefix}/`)
  const isResearchTypecheckPath = (rel: string, type: 'directory' | 'regular') =>
    rel === researchAsset || (type === 'directory' && researchAsset.startsWith(`${rel}/`))
  const allow = (rel: string, type: 'directory' | 'regular') =>
    !isUnder('services/bayn/formal', rel) &&
    !isUnder('services/bayn/colab', rel) &&
    (!isUnder('services/bayn/research', rel) || isResearchTypecheckPath(rel, type)) &&
    (type === 'directory' ||
      ['package.json', 'bun.lock', 'bunfig.toml', '.npmrc', 'tsconfig.base.json'].includes(rel) ||
      isUnder('services/bayn', rel) ||
      isUnder('docs/bayn/jev-migration-acceptance-v2.json', rel))

  for (const ancestor of [
    'services/bayn/research',
    'services/bayn/research/src',
    'services/bayn/research/src/bayn_research',
    'services/bayn/research/src/bayn_research/jev',
  ]) {
    expect(allow(ancestor, 'directory'), ancestor).toBe(true)
  }
  expect(allow(researchAsset, 'regular')).toBe(true)
  expect(allow('services/bayn/src/index.ts', 'regular')).toBe(true)
  expect(allow('services/bayn/tools/ontology/auto-ontology-knowledge.ts', 'regular')).toBe(true)
  expect(allow('services/bayn/gepa/native.py', 'regular')).toBe(true)
  expect(allow('docs/bayn/jev-migration-acceptance-v2.json', 'regular')).toBe(true)

  for (const [excluded, type] of [
    ['services/bayn/formal', 'directory'],
    ['services/bayn/colab', 'directory'],
    ['services/bayn/colab/sweep_cpcv_gpu.py', 'regular'],
    ['services/bayn/research/tests', 'directory'],
    ['services/bayn/research/pyproject.toml', 'regular'],
    ['services/bayn/research/uv.lock', 'regular'],
    ['services/bayn/research/src/bayn_research/playground', 'directory'],
    ['services/bayn/research/src/bayn_research/playground/context.py', 'regular'],
    ['services/bayn/research/src/bayn_research/experiments/ontology_bridge.py', 'regular'],
    ['services/bayn/research/src/bayn_research/jev/questions.py', 'regular'],
  ] as const) {
    expect(allow(excluded, type), excluded).toBe(false)
  }

  // Verify the pinned jaggedness.json asset exists at its expected location in the repo.
  expect(readFileSync(join(root, researchAsset), 'utf8').length).toBeGreaterThan(0)
  expect(dirname(researchAsset)).toBe('services/bayn/research/src/bayn_research/jev')
})

test('bayn.nix buildCommands contains no unescaped Nix string delimiters or unintended interpolations', () => {
  const template = extractBuildScriptTemplate()
  // Reject bash single-quote escapes inside a Nix '' ... '' string (caught bayn.nix:193 syntax error).
  expect(template).not.toContain("'\\''")
  const allowedInterpolations = new Set([
    '${nodejs}',
    '${lib.concatStringsSep " " bundledEntrypoints}',
    '${lib.concatStringsSep " " helpCommands}',
    '${buildDefines}',
    '${frozenControl.source}',
    '${frozenControl.dependencies}',
    '${lib.escapeShellArg repoRevision}',
    '${lib.escapeShellArg strategyName}',
    '${lib.escapeShellArg strategyBehaviorHash}',
    '${lib.escapeShellArg strategyParameterHash}',
    '${lib.escapeShellArg strategyProtocolHash}',
    '${lib.escapeShellArg executionRiskPolicyHash}',
    '${lib.optionalString research "\\"\\$bayn_build_logs/frozen-control.log\\""}',
  ])
  const stripped = template
    .replaceAll("''${", '')
    .replace(/\$\{lib\.optionalString research ''\n[\s\S]*?\n        ''\}/g, '')
    .replace(/\$\{if research then ''\n[\s\S]*?\n        '' else ''\n[\s\S]*?\n        ''\}/g, '')
    .replace(/\$\{lib\.optionalString research "\\"\$bayn_build_logs\/frozen-control\.log\\""\}/g, '')
  const remaining = stripped.match(/\$\{[^}]*\}/g) ?? []
  for (const expr of remaining) {
    expect(allowedInterpolations.has(expr), `Unexpected Nix interpolation in bayn.nix buildCommands: ${expr}`).toBe(true)
  }
})

test('bayn.nix split chunk closure verifier enforces flat chunks, dynamic imports, hashes, worker URLs, and smoke boot', () => {
  const missingChunk = makeFixture(false).execute('chunk-missing-file')
  expect(missingChunk.code).not.toBe(0)
  expect(missingChunk.stderr + missingChunk.stdout).toContain('Missing imported bundle chunk')

  const missingDynamic = makeFixture(false).execute('chunk-missing-dynamic')
  expect(missingDynamic.code).not.toBe(0)
  expect(missingDynamic.stderr + missingDynamic.stdout).toContain('chunk-Undici-yhthtdnp.js')

  const nestedEscape = makeFixture(false).execute('chunk-nested-escape')
  expect(nestedEscape.code).not.toBe(0)
  expect(nestedEscape.stderr + nestedEscape.stdout).toContain('escapes flat dist directory')

  const missingHash = makeFixture(false).execute('chunk-missing-hash')
  expect(missingHash.code).not.toBe(0)
  expect(missingHash.stderr + missingHash.stdout).toContain('missing expected string')

  const badWorker = makeFixture(false).execute('chunk-bad-worker-url')
  expect(badWorker.code).not.toBe(0)
  expect(badWorker.stderr + badWorker.stdout).toContain('Missing worker module')

  const badTernaryWorker = makeFixture(false).execute('chunk-bad-ternary-worker-url')
  expect(badTernaryWorker.code).not.toBe(0)
  expect(badTernaryWorker.stderr + badTernaryWorker.stdout).toContain('missing-worker.js')

  const smokeCrash = makeFixture(false).execute('worker-smoke-crash')
  expect(smokeCrash.code).not.toBe(0)
  expect(smokeCrash.stderr + smokeCrash.stdout).toContain('synthetic worker startup crash')

  const goodWorker = makeFixture(false).execute('chunk-good-worker-url')
  expect(goodWorker.code, goodWorker.stderr + goodWorker.stdout).toBe(0)
})

test('bayn.nix separates immutable bayn-runtime-deps from per-commit bayn-runtime-root', () => {
  expect(baynNix).toContain('separateRuntimeDeps = true;')
  expect(baynNix).toContain('maxLayers = 26;')
  expect(baynNix).not.toContain('scripts/copy-runtime-dependencies.mjs')
  expect(baynNix).toContain('for chunk_file in "$TMPDIR/work/services/bayn/dist"/chunk-*.js; do')
  expect(baynNix).not.toContain('dist/chunks')
  expect(baynNix).toContain('chunk-[name]-[hash].js')
  expect(runtimeRootNix).toContain('separateRuntimeDeps ? false,')
  expect(runtimeRootNix).toContain('pname = "bayn-runtime-deps";')
  expect(runtimeRootNix).toContain('path = repoRoot + "/services/bayn/scripts/copy-runtime-dependencies.mjs";')
  expect(runtimeRootNix).toContain('chmod -R u+w "$out/app/services/bayn/node_modules"')
  expect(runtimeRootNix).toContain(
    'ln -s ${runtimeDeps}/app/services/bayn/node_modules "$out/app/services/bayn/node_modules"',
  )
  expect(runtimeRootNix).toContain('${lib.optionalString separateRuntimeDeps')
  // runtimeDeps must never reference runtimeSource so source-only edits reuse the cached layer.
  const runtimeDepsBlock = runtimeRootNix.match(/runtimeDeps = pkgs\.stdenvNoCC\.mkDerivation \{[\s\S]*?\n  \};/)?.[0]
  expect(runtimeDepsBlock).toBeDefined()
  expect(runtimeDepsBlock).not.toContain('runtimeSource')
})
