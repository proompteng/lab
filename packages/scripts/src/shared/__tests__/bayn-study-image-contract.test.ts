import { afterEach, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../../../', import.meta.url))
const image = readFileSync(join(root, 'nix/images/bayn.nix'), 'utf8')
const dailyBundles = ['restate-daily-sleeves-server', 'bayn-daily-scorecard'] as const
const temporary: string[] = []
const scratch = () => {
  const path = mkdtempSync(join(tmpdir(), 'bayn-study-image-'))
  temporary.push(path)
  return path
}
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})
const put = (base: string, path: string, text = '', executable = false) => {
  const target = join(base, path)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, text)
  if (executable) chmodSync(target, 0o755)
}
const run = (args: string[], env: Record<string, string | undefined> = {}) => {
  const result = Bun.spawnSync(args, { env: { ...process.env, ...env } })
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
}

test('the installed wrapper invokes image Node and forwards arguments without configuration', () => {
  const body = image.match(
    /studyExportCommand = pkgs.writeShellScriptBin "bayn-jev-study-export" ''\n([\s\S]*?)\n  '';/,
  )?.[1]
  expect(body).toBeDefined()
  const path = scratch()
  put(path, 'bin/node', '#!/bin/sh\nprintf "%s\\n" "$@"\n', true)
  put(path, 'wrapper', body!.replaceAll("''${", '${'))
  const result = run(['bash', join(path, 'wrapper'), '--session', '2026-11-11', '--output', '/private/with spaces'], {
    BAYN_IMAGE_ROOT: path,
  })
  expect(result.code).toBe(0)
  expect(result.stdout.trim().split('\n')).toEqual([
    `${path}/app/services/bayn/dist/jev-study-export-command.js`,
    '--session',
    '2026-11-11',
    '--output',
    '/private/with spaces',
  ])
})

const archive = (
  role: 'research' | 'trading',
  options: {
    bundle?: boolean
    wrapper?: boolean
    screenBundle?: boolean
    screenWrapper?: boolean
    reportWorker?: boolean
    dailyBundle?: { name: (typeof dailyBundles)[number]; present: boolean }
  } = {},
) => {
  const path = scratch()
  const fs = join(path, 'rootfs')
  const tarRoot = join(path, 'archive')
  mkdirSync(tarRoot)
  put(fs, 'bin/node', '#!/bin/sh\nexit 0\n', true)
  const commands =
    role === 'research'
      ? [
          'restate-research-server',
          'system-assessment-command',
          'forward-performance-command',
          'research-command',
          'jev-evaluation-command',
          'backtest-command',
          'frozen-control-command',
          'control-study-command',
          'native-arrival-export-command',
        ]
      : [
          'index',
          'restate-execution-server',
          'restate-execution-activate',
          'market-projection-worker',
          'decision-construction-worker',
          'forward-performance-command',
          'control-opening-command',
          'inference-cost-command',
          'streaming-diagnostics-command',
          'glitchtip-smoke-command',
          'jev-rehearsal-command',
          'valkey-command',
          'backtest-command',
        ]
  for (const command of commands)
    put(
      fs,
      `app/services/bayn/dist/${command}.js`,
      'this.#connectController?.abort()\nthis.#connectWithSignal(retries, controller.signal)\nAbortSignal.any([withDefaults.signal, signal])',
    )
  if (options.reportWorker !== false) put(fs, 'app/services/bayn/dist/forward-performance-verification-worker.js')
  const wrappers =
    role === 'research'
      ? [
          'system-assessment',
          'forward-performance',
          'research',
          'jev-evaluate',
          'backtest',
          'frozen-control-backtest',
          'control-study',
          'native-arrival-export',
          'gepa',
          'gepa-native',
        ]
      : ['inference-cost', 'forward-performance', 'control-opening']
  for (const command of wrappers) put(fs, `bin/bayn-${command}`, '#!/bin/sh\nexit 0\n', true)
  put(fs, 'app/services/bayn/dist/jev-compiler-dependencies.json', '{}')
  if (role === 'research') {
    put(fs, 'app/services/bayn/dist/frozen-control-compiler.json', '{}')
    for (const runner of ['runner', 'native']) put(fs, `app/services/bayn/gepa/${runner}.py`)
    for (const command of ['git', 'bun', 'crane']) put(fs, `bin/${command}`, '#!/bin/sh\nexit 0\n', true)
  }
  if (options.bundle) put(fs, 'app/services/bayn/dist/jev-study-export-command.js')
  if (options.wrapper) put(fs, 'bin/bayn-jev-study-export', '#!/bin/sh\nexit 0\n', true)
  if (options.screenBundle ?? role === 'research') put(fs, 'app/services/bayn/dist/equity-edge-screen.js')
  if (options.screenWrapper ?? role === 'research') put(fs, 'bin/bayn-equity-edge-screen', '#!/bin/sh\nexit 0\n', true)
  for (const name of dailyBundles) {
    if (options.dailyBundle?.name === name ? options.dailyBundle.present : role === 'research')
      put(fs, `app/services/bayn/dist/${name}.js`)
  }
  expect(run(['tar', '-cf', join(tarRoot, 'layer.tar'), '-C', fs, '.']).code).toBe(0)
  put(tarRoot, 'manifest.json', JSON.stringify([{ Layers: ['layer.tar'] }]))
  const result = join(path, 'image.tar')
  expect(run(['tar', '-cf', result, '-C', tarRoot, '.']).code).toBe(0)
  return run(['bash', join(root, 'nix/verify-bayn-image-command.sh'), result, role], {
    BAYN_VERIFY_ALLOW_NON_NIX_ARCHIVE: 'true',
  })
}

test('the research archive requires the exporter bundle and executable together', () => {
  expect(archive('research', { bundle: true, wrapper: true }).code).toBe(0)
  const missingBundle = archive('research', { wrapper: true })
  expect(missingBundle.code).not.toBe(0)
  expect(missingBundle.stderr).toContain('jev-study-export-command.js')
  const missingWrapper = archive('research', { bundle: true })
  expect(missingWrapper.code).not.toBe(0)
  expect(missingWrapper.stderr).toContain('bayn-jev-study-export')
})

test.each(['research', 'trading'] as const)('the %s archive requires the report verification worker', (role) => {
  const result = archive(role, { reportWorker: false, bundle: role === 'research', wrapper: role === 'research' })
  expect(result.code).not.toBe(0)
  expect(result.stderr).toContain('forward-performance-verification-worker.js')
})

test('the trading archive rejects either exporter artifact', () => {
  expect(archive('trading').code).toBe(0)
  const bundle = archive('trading', { bundle: true })
  expect(bundle.code).not.toBe(0)
  expect(bundle.stderr).toContain('research bundle jev-study-export-command')
  const wrapper = archive('trading', { wrapper: true })
  expect(wrapper.code).not.toBe(0)
  expect(wrapper.stderr).toContain('research executable bayn-jev-study-export')
})

for (const name of dailyBundles) {
  test(`only the research archive can contain ${name}`, () => {
    const research = archive('research', { bundle: true, wrapper: true, dailyBundle: { name, present: false } })
    expect(research.code).not.toBe(0)
    expect(research.stderr).toContain(`${name}.js`)
    const trading = archive('trading', { dailyBundle: { name, present: true } })
    expect(trading.code).not.toBe(0)
    expect(trading.stderr).toContain(`research bundle ${name}`)
  })
}

test('the research archive requires both equity-screen artifacts and trading rejects either one', () => {
  const missingBundle = archive('research', { bundle: true, wrapper: true, screenBundle: false })
  expect(missingBundle.code).not.toBe(0)
  expect(missingBundle.stderr).toContain('equity-edge-screen.js')
  const missingWrapper = archive('research', { bundle: true, wrapper: true, screenWrapper: false })
  expect(missingWrapper.code).not.toBe(0)
  expect(missingWrapper.stderr).toContain('bayn-equity-edge-screen')
  const bundle = archive('trading', { screenBundle: true })
  expect(bundle.code).not.toBe(0)
  expect(bundle.stderr).toContain('research bundle equity-edge-screen')
  const wrapper = archive('trading', { screenWrapper: true })
  expect(wrapper.code).not.toBe(0)
  expect(wrapper.stderr).toContain('research executable bayn-equity-edge-screen')
})

test('the equity-screen wrapper invokes image Node and preserves pinned input arguments', () => {
  const body = image.match(
    /equityEdgeScreenCommand = pkgs.writeShellScriptBin "bayn-equity-edge-screen" ''\n([\s\S]*?)\n  '';/,
  )?.[1]
  expect(body).toBeDefined()
  const path = scratch()
  put(path, 'bin/node', '#!/bin/sh\nprintf "%s\\n" "$@"\n', true)
  put(path, 'wrapper', body!.replaceAll("''${", '${'))
  const args = [
    '--input',
    '/private/with spaces/input.json',
    '--input-sha256',
    'a'.repeat(64),
    '--source',
    '/private/pages.ndjson',
    '--output',
    '/private/new report.json',
  ]
  const result = run(['bash', join(path, 'wrapper'), ...args], { BAYN_IMAGE_ROOT: path })
  expect(result.code).toBe(0)
  expect(result.stdout.trim().split('\n')).toEqual([`${path}/app/services/bayn/dist/equity-edge-screen.js`, ...args])
})

const makeSplitTradingArchive = (options: {
  chunkBody?: string
  includeChunk?: boolean
  includeLazyChunk?: boolean
  importSpecifier?: string
  lazyImportSpecifier?: string
}) => {
  const path = scratch()
  const fs = join(path, 'rootfs')
  const tarRoot = join(path, 'archive')
  mkdirSync(tarRoot)
  put(fs, 'bin/node', '#!/bin/sh\nexit 0\n', true)
  const lazySpecifier = options.lazyImportSpecifier ?? './chunk-Undici-yhthtdnp.js'
  const chunkContent =
    options.chunkBody ??
    `const loadUndici = () => import("${lazySpecifier}");\nthis.#connectController?.abort()\nthis.#connectWithSignal(retries, controller.signal)\nAbortSignal.any([withDefaults.signal, signal])\n`
  if (options.includeChunk !== false) {
    put(fs, 'app/services/bayn/dist/chunk-redis-abc123.js', chunkContent)
  }
  if (options.includeLazyChunk !== false) {
    put(fs, 'app/services/bayn/dist/chunk-Undici-yhthtdnp.js', 'export const undici = true;\n')
  }
  const importSpecifier = options.importSpecifier ?? './chunk-redis-abc123.js'
  const commands = [
    'index',
    'restate-execution-server',
    'restate-execution-activate',
    'market-projection-worker',
    'decision-construction-worker',
    'forward-performance-command',
    'forward-performance-verification-worker',
    'control-opening-command',
    'inference-cost-command',
    'streaming-diagnostics-command',
    'glitchtip-smoke-command',
    'jev-rehearsal-command',
    'valkey-command',
    'backtest-command',
  ]
  for (const command of commands) {
    put(
      fs,
      `app/services/bayn/dist/${command}.js`,
      ['index', 'restate-execution-server', 'valkey-command'].includes(command)
        ? `import "${importSpecifier}";\n`
        : 'export const ok = true;\n',
    )
  }
  for (const wrapper of ['inference-cost', 'forward-performance', 'control-opening']) {
    put(fs, `bin/bayn-${wrapper}`, '#!/bin/sh\nexit 0\n', true)
  }
  put(fs, 'app/services/bayn/dist/jev-compiler-dependencies.json', '{}')
  expect(run(['tar', '-cf', join(tarRoot, 'layer-app.tar'), '-C', fs, '.']).code).toBe(0)
  put(tarRoot, 'manifest.json', JSON.stringify([{ Layers: ['layer-app.tar'] }]))
  const result = join(path, 'image.tar')
  expect(run(['tar', '-cf', result, '-C', tarRoot, '.']).code).toBe(0)
  return run(['bash', join(root, 'nix/verify-bayn-image-command.sh'), result, 'trading'], {
    BAYN_VERIFY_ALLOW_NON_NIX_ARCHIVE: 'true',
  })
}

test('trading verifier accepts flat split chunks including dynamic lazy imports and Redis cancellation', () => {
  const result = makeSplitTradingArchive({})
  expect(result.code, result.stderr).toBe(0)
  expect(result.stdout).toContain('verified in archive')
})

test('trading verifier rejects missing, lazy-missing, non-flat, escaping, or non-cancelling split chunks', () => {
  const missingChunk = makeSplitTradingArchive({ includeChunk: false })
  expect(missingChunk.code).not.toBe(0)
  expect(missingChunk.stderr).toContain('chunk-redis-abc123.js')

  const missingLazyChunk = makeSplitTradingArchive({ includeLazyChunk: false })
  expect(missingLazyChunk.code).not.toBe(0)
  expect(missingLazyChunk.stderr).toContain('chunk-Undici-yhthtdnp.js')

  const nestedLazyChunk = makeSplitTradingArchive({ lazyImportSpecifier: './chunks/Undici-yhthtdnp.js' })
  expect(nestedLazyChunk.code).not.toBe(0)
  expect(nestedLazyChunk.stderr).toContain('non-flat chunk path')

  const nestedChunk = makeSplitTradingArchive({ importSpecifier: './chunks/redis-abc123.js' })
  expect(nestedChunk.code).not.toBe(0)
  expect(nestedChunk.stderr).toContain('non-flat chunk path')

  const escapingChunk = makeSplitTradingArchive({ importSpecifier: '../redis-abc123.js' })
  expect(escapingChunk.code).not.toBe(0)
  expect(escapingChunk.stderr).toContain('outside flat dist directory')

  const missingNeedle = makeSplitTradingArchive({ chunkBody: 'export const broken = true;\n' })
  expect(missingNeedle.code).not.toBe(0)
  expect(missingNeedle.stderr).toContain('missing native Redis connection cancellation')
})
