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
      .filter((step: { uses?: string }) => step.uses === 'actions/cache@v4')
      .map((step: { with: unknown }) => step.with),
  ).toEqual([
    {
      path: '${{ runner.temp }}/lean-${{ env.LEAN_VERSION }}-linux.tar.zst',
      key: 'bayn-lean-toolchain-linux-${{ env.LEAN_VERSION }}-${{ env.LEAN_SHA256 }}',
    },
    {
      path: 'services/bayn/formal/.lake',
      key: `${native}-${pins}-${proofs}`,
      'restore-keys': `${native}-${pins}-`,
    },
  ])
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

test('cache restores never select or skip the proof, TLA+, or database conformance gates', () => {
  for (const job of [verify, tla]) {
    expect(job.if).toBeUndefined()
    expect(job['continue-on-error']).toBeUndefined()
  }
  const gates = [...verify.steps, ...tla.steps].filter((step: { run?: string }) =>
    /verify:formal|verify:tla|conform to Lean|system-assessment\/postgres\.integration/.test(step.run ?? ''),
  )
  expect(gates).toHaveLength(4)
  for (const gate of gates) {
    expect(gate.if).toBeUndefined()
    expect(gate['continue-on-error']).toBeUndefined()
  }
})

test('schedules the critical-path verify job ahead of tla and caches Temurin by its pinned SHA-256', () => {
  const workflow = YAML.parse(readFileSync(new URL('.github/workflows/bayn-formal.yml', root), 'utf8'))
  expect(Object.keys(workflow.jobs)).toEqual(['verify', 'tla'])
  expect(tla.env.TEMURIN_SHA256).toMatch(/^[0-9a-f]{64}$/)
  expect(
    tla.steps
      .filter((step: { uses?: string }) => step.uses === 'actions/cache@v4')
      .map((step: { with: unknown }) => step.with),
  ).toEqual([
    {
      path: '${{ runner.temp }}/temurin-${{ env.TEMURIN_VERSION }}.tar.gz',
      key: 'bayn-temurin-linux-${{ env.TEMURIN_VERSION }}-${{ env.TEMURIN_SHA256 }}',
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
