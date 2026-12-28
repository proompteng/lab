import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from 'bun:test'
import YAML from 'yaml'

const root = new URL('../../../../', import.meta.url)
const { verify, tla } = YAML.parse(readFileSync(new URL('.github/workflows/bayn-formal.yml', root), 'utf8')).jobs
const install = verify.steps.find((step: { name?: string }) => step.name === 'Install pinned Lean and sandbox checker')
const pins =
  "${{ hashFiles('services/bayn/formal/lean-toolchain', 'services/bayn/formal/lake-manifest.json', 'services/bayn/formal/lakefile.toml') }}"
const proofs = "${{ hashFiles('services/bayn/formal/**/*.lean') }}"
const native = 'bayn-lean-linux-${{ runner.arch }}-${{ env.LEAN_SHA256 }}'

test('keys the verified toolchain by its pin and Lake by both its pins and proof sources', () => {
  const version = readFileSync(new URL('services/bayn/formal/lean-toolchain', root), 'utf8')
    .trim()
    .replace('leanprover/lean4:v', '')
  expect(verify.env.LEAN_VERSION).toBe(version)
  expect(verify.env.LEAN_SHA256).toMatch(/^[0-9a-f]{64}$/)
  expect(
    verify.steps
      .filter((step: { uses?: string }) => step.uses === 'actions/cache/restore@v4')
      .map((step: { id?: string; with: unknown }) => ({ id: step.id, with: step.with })),
  ).toEqual([
    {
      id: 'lean-toolchain-cache',
      with: {
        path: '${{ runner.temp }}/lean-${{ env.LEAN_VERSION }}-linux.tar.zst',
        key: 'bayn-lean-toolchain-linux-${{ env.LEAN_VERSION }}-${{ env.LEAN_SHA256 }}',
      },
    },
    {
      id: 'lake-cache',
      with: {
        path: 'services/bayn/formal/.lake',
        key: `${native}-${pins}-${proofs}`,
        'restore-keys': `${native}-${pins}-`,
      },
    },
  ])
  expect(
    verify.steps
      .filter((step: { uses?: string }) => step.uses === 'actions/cache/save@v4')
      .map((step: { if?: string; with: unknown }) => ({ if: step.if, with: step.with })),
  ).toEqual([
    {
      if: "steps.lean-toolchain-cache.outputs.cache-hit != 'true'",
      with: {
        path: '${{ runner.temp }}/lean-${{ env.LEAN_VERSION }}-linux.tar.zst',
        key: 'bayn-lean-toolchain-linux-${{ env.LEAN_VERSION }}-${{ env.LEAN_SHA256 }}',
      },
    },
    {
      if: "steps.lake-cache.outputs.cache-hit != 'true'",
      with: {
        path: 'services/bayn/formal/.lake',
        key: `${native}-${pins}-${proofs}`,
      },
    },
  ])
  expect(install.run).toContain("tar -I 'zstd -T0'")
  const verifyInstall = verify.steps.find((step: { name?: string }) => step.name === 'Install TypeScript dependencies')
  expect(verifyInstall.run).toBe('bun install --frozen-lockfile --ignore-scripts --filter @proompteng/bayn')
  const tsCheckInVerify = verify.steps.find(
    (step: { name?: string }) => step.name === 'Check isolated formal TypeScript',
  )
  const tsCheckInTla = tla.steps.find((step: { name?: string }) => step.name === 'Check isolated formal TypeScript')
  expect(tsCheckInVerify).toBeUndefined()
  expect(tsCheckInTla).toBeDefined()
  expect(tsCheckInTla.if).toBeUndefined()
})

test.each(['miss', 'hit', 'corrupt'])('Lean installer handles a cache %s without bypassing the checksum', (state) => {
  const directory = mkdtempSync(join(tmpdir(), 'bayn-lean-cache-'))
  try {
    const data = 'pinned toolchain archive fixture'
    const archive = join(directory, `lean-${verify.env.LEAN_VERSION}-linux.tar.zst`)
    if (state !== 'miss') writeFileSync(archive, state === 'hit' ? data : 'corrupt cache entry')
    const pathFile = join(directory, 'github-path')
    writeFileSync(pathFile, '')
    const result = Bun.spawnSync(
      [
        'bash',
        '-c',
        `sudo() { :; }
bwrap() { :; }
curl() {
  [[ "$1" = --fail && "$2" = --location && "$3" = --retry && "$5" = -o ]] || return 2
  [[ "$7" = "https://github.com/leanprover/lean4/releases/download/v$LEAN_VERSION/lean-$LEAN_VERSION-linux.tar.zst" ]] || return 2
  touch "$RUNNER_TEMP/downloaded"
  printf '%s' "$ARCHIVE_DATA" > "$6"
}
tar() { touch "$RUNNER_TEMP/extracted"; }
${install.run}`,
      ],
      {
        env: {
          ...process.env,
          RUNNER_TEMP: directory,
          GITHUB_PATH: pathFile,
          LEAN_VERSION: verify.env.LEAN_VERSION,
          LEAN_SHA256: createHash('sha256').update(data).digest('hex'),
          ARCHIVE_DATA: data,
        },
      },
    )
    expect(result.exitCode).toBe(state === 'corrupt' ? 1 : 0)
    expect(existsSync(join(directory, 'downloaded'))).toBe(state === 'miss')
    expect(readFileSync(pathFile, 'utf8')).toBe(
      state === 'corrupt' ? '' : `${directory}/lean-${verify.env.LEAN_VERSION}-linux/bin\n`,
    )
    expect(existsSync(join(directory, 'extracted'))).toBe(state !== 'corrupt')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('Lean installer skips apt-get when bwrap and zstd exist, installs missing tools, and always sets bwrap setuid', () => {
  for (const scenario of ['both-present', 'missing-bwrap', 'missing-both'] as const) {
    const directory = mkdtempSync(join(tmpdir(), 'bayn-lean-apt-'))
    try {
      const data = 'pinned toolchain archive fixture'
      const archive = join(directory, `lean-${verify.env.LEAN_VERSION}-linux.tar.zst`)
      writeFileSync(archive, data)
      const pathFile = join(directory, 'github-path')
      const sudoLog = join(directory, 'sudo.log')
      const stubBin = join(directory, 'bin')
      Bun.spawnSync(['mkdir', '-p', stubBin])
      writeFileSync(pathFile, '')
      writeFileSync(sudoLog, '')
      if (scenario === 'both-present') {
        writeFileSync(join(stubBin, 'bwrap'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 })
        writeFileSync(join(stubBin, 'zstd'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 })
      } else if (scenario === 'missing-bwrap') {
        writeFileSync(join(stubBin, 'zstd'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 })
      }
      const result = Bun.spawnSync(
        [
          'bash',
          '-c',
          `sudo() {
  echo "$*" >> "$SUDO_LOG"
  if [[ "$1" == apt-get && "$2" == install ]]; then
    for pkg in "$@"; do
      case "$pkg" in
        bubblewrap) printf '#!/usr/bin/env bash\\nexit 0\\n' > "$STUB_BIN/bwrap"; chmod +x "$STUB_BIN/bwrap" ;;
        zstd) printf '#!/usr/bin/env bash\\nexit 0\\n' > "$STUB_BIN/zstd"; chmod +x "$STUB_BIN/zstd" ;;
      esac
    done
  fi
}
command() {
  if [[ "$1" == -v && ( "$2" == bwrap || "$2" == zstd ) ]]; then
    [[ -x "$STUB_BIN/$2" ]] && { echo "$STUB_BIN/$2"; return 0; }
    return 1
  fi
  builtin command "$@"
}
tar() { touch "$RUNNER_TEMP/extracted"; }
${install.run}`,
        ],
        {
          env: {
            ...process.env,
            RUNNER_TEMP: directory,
            GITHUB_PATH: pathFile,
            STUB_BIN: stubBin,
            SUDO_LOG: sudoLog,
            LEAN_VERSION: verify.env.LEAN_VERSION,
            LEAN_SHA256: createHash('sha256').update(data).digest('hex'),
          },
        },
      )
      expect(result.exitCode, `${scenario}: ${result.stderr.toString()}`).toBe(0)
      const calls = readFileSync(sudoLog, 'utf8').trim().split('\n').filter(Boolean)
      const expected =
        scenario === 'both-present'
          ? [`chmod u+s ${stubBin}/bwrap`]
          : [
              'apt-get update -qq',
              `apt-get install -y --no-install-recommends ${scenario === 'missing-bwrap' ? 'bubblewrap' : 'bubblewrap zstd'}`,
              `chmod u+s ${stubBin}/bwrap`,
            ]
      expect(calls, scenario).toEqual(expected)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }
})

test('cache restores never select or skip the proof, TLA+, or database conformance gates', () => {
  for (const job of [verify, tla]) {
    expect(job.if).toBeUndefined()
    expect(job['continue-on-error']).toBeUndefined()
  }
  const gates = [...verify.steps, ...tla.steps].filter((step: { run?: string }) =>
    /verify:formal --with-postgres|verify:tla|formal\/tsconfig\.json/.test(step.run ?? ''),
  )
  expect(gates).toHaveLength(3)
  for (const gate of gates) {
    expect(gate.if).toBeUndefined()
    expect(gate['continue-on-error']).toBeUndefined()
  }
})

test('Mathlib cache miss runs lake exe cache get without PostgreSQL service env vars', () => {
  const formalStep = verify.steps.find((step: { run?: string }) => /verify:formal --with-postgres/.test(step.run ?? ''))
  expect(formalStep).toBeDefined()
  expect(formalStep.env?.BAYN_TEST_POSTGRES_URL).toBeUndefined()
  const directory = mkdtempSync(join(tmpdir(), 'bayn-lake-cache-env-'))
  try {
    const log = join(directory, 'calls.log')
    const bin = join(directory, 'bin')
    Bun.spawnSync(['mkdir', '-p', bin])
    const stub = (name: string, body: string) =>
      writeFileSync(join(bin, name), `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`, { mode: 0o755 })
    stub(
      'lake',
      `printf 'lake:%s:%s:%s\\n' "$*" "\${POSTGRES_CONTAINER:-UNSET}" "\${BAYN_TEST_POSTGRES_URL:-UNSET}" >> "${log}"`,
    )
    stub('docker', `printf 'docker:%s\\n' "$2" >> "${log}"`)
    stub(
      'bun',
      `printf 'bun:%s:%s:%s\\n' "$*" "\${POSTGRES_CONTAINER:-UNSET}" "\${BAYN_TEST_POSTGRES_URL:-UNSET}" >> "${log}"`,
    )
    const result = Bun.spawnSync(['bash', '-c', formalStep.run], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env['PATH'] ?? ''}`,
        LAKE_CACHE_HIT: 'false',
        POSTGRES_CONTAINER: 'pg-container-xyz',
        BAYN_TEST_POSTGRES_URL: 'postgresql://leaked@127.0.0.1:5432/leaked_test',
      },
    })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual([
      'lake:exe cache get Mathlib.Probability.Moments.SubGaussian Mathlib.Probability.Martingale.OptionalStopping:UNSET:UNSET',
      'docker:pg-container-xyz',
      'bun:../tools/formal/orchestrate-lean.ts verify:formal --with-postgres:UNSET:postgresql://bayn:bayn@127.0.0.1:5432/bayn_formal_test',
    ])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('schedules the critical-path verify job ahead of tla and caches Temurin by its pinned SHA-256', () => {
  const workflow = YAML.parse(readFileSync(new URL('.github/workflows/bayn-formal.yml', root), 'utf8'))
  expect(Object.keys(workflow.jobs)).toEqual(['verify', 'tla'])
  expect(tla.env.TEMURIN_SHA256).toMatch(/^[0-9a-f]{64}$/)
  expect(
    tla.steps
      .filter((step: { uses?: string }) => step.uses === 'actions/cache/restore@v4')
      .map((step: { id?: string; with: unknown }) => ({ id: step.id, with: step.with })),
  ).toEqual([
    {
      id: 'temurin-cache',
      with: {
        path: '${{ runner.temp }}/temurin-${{ env.TEMURIN_VERSION }}.tar.gz',
        key: 'bayn-temurin-linux-${{ env.TEMURIN_VERSION }}-${{ env.TEMURIN_SHA256 }}',
      },
    },
  ])
  expect(
    tla.steps
      .filter((step: { uses?: string }) => step.uses === 'actions/cache/save@v4')
      .map((step: { if?: string; with: unknown }) => ({ if: step.if, with: step.with })),
  ).toEqual([
    {
      if: "steps.temurin-cache.outputs.cache-hit != 'true'",
      with: {
        path: '${{ runner.temp }}/temurin-${{ env.TEMURIN_VERSION }}.tar.gz',
        key: 'bayn-temurin-linux-${{ env.TEMURIN_VERSION }}-${{ env.TEMURIN_SHA256 }}',
      },
    },
  ])
})

test.each(['miss', 'hit', 'corrupt'])(
  'Temurin installer handles a cache %s without bypassing the checksum',
  (state) => {
    const download = tla.steps.find((step: { name?: string }) => step.name === 'Download pinned Temurin 21.0.9 archive')
    const directory = mkdtempSync(join(tmpdir(), 'bayn-temurin-cache-'))
    try {
      const data = 'pinned temurin archive fixture'
      const archive = join(directory, `temurin-${tla.env.TEMURIN_VERSION}.tar.gz`)
      if (state !== 'miss') writeFileSync(archive, state === 'hit' ? data : 'corrupt cache entry')
      const result = Bun.spawnSync(
        [
          'bash',
          '-c',
          `curl() {
  [[ "$1" = --fail && "$2" = --location && "$3" = --retry && "$5" = --output ]] || return 2
  touch "$RUNNER_TEMP/downloaded"
  printf '%s' "$ARCHIVE_DATA" > "$6"
}
${download.run}`,
        ],
        {
          env: {
            ...process.env,
            RUNNER_TEMP: directory,
            TEMURIN_VERSION: tla.env.TEMURIN_VERSION,
            TEMURIN_SHA256: createHash('sha256').update(data).digest('hex'),
            ARCHIVE_DATA: data,
          },
        },
      )
      expect(result.exitCode).toBe(state === 'corrupt' ? 1 : 0)
      expect(existsSync(join(directory, 'downloaded'))).toBe(state === 'miss')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  },
)
