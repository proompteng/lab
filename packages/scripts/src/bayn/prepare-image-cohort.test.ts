import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const source = '1'.repeat(40)
const timestamp = '2026-11-21T10:00:00+00:00'
const names = ['bayn', 'bayn-research', 'bayn-broker-feed'] as const
const architectures = ['amd64', 'arm64'] as const
const image = (name: string) => `registry.ide-newton.ts.net/lab/${name}`
const childDigest = (member: number, architecture: number) =>
  `sha256:${String(member * 2 + architecture + 1).repeat(64)}`
const indexDigest = (member: number) => `sha256:${['a', 'b', 'c'][member].repeat(64)}`
const config = (architecture: string, revision = source, created = timestamp) => ({
  os: 'linux',
  architecture,
  config: { Labels: { 'org.opencontainers.image.revision': revision, 'org.opencontainers.image.created': created } },
})
type Registry = {
  tags: Record<string, string>
  configs: Record<string, unknown>
  indexDigests: Record<string, string>
  checkout: string
  failIndex?: string
  corruptPinnedIndex?: string
  pinnedAnnotationMutation?: { image: string; key: string }
  pinnedDescriptorMutation?: { image: string; kind: 'extra' | 'missing' | 'duplicate' }
}

const tools = mkdtempSync(join(tmpdir(), 'bayn-cohort-tools-'))
afterAll(() => rmSync(tools, { recursive: true, force: true }))
const executable = `#!/bin/bash
set -eu
cd "$REGISTRY_DIR"
tool=\${0##*/}
printf '%s %s\\n' "$tool" "$*" >> "./calls"
if [ -n "\${CHECK_PARALLEL:-}" ]; then
  case "$tool $*" in
    "crane digest "*-amd64|"crane digest "*-arm64) peers=6 ;;
    "regctl index create "*) peers=3 ;;
    *) peers=0 ;;
  esac
  if [ "$peers" -gt 0 ]; then
    : > "./$peers.$$"
    # Wait for every sibling to start before any of them can finish.
    ready() { [ "$#" -eq "$peers" ]; }
    attempts=0
    until ready "./$peers".*; do
      attempts=$((attempts + 1))
      [ "$attempts" -lt 100 ] || exit 42
      /bin/sleep 0.01
    done
  fi
fi
if [ "$tool" = regctl ]; then set -- "$1" "$2" "$3"; fi
key="$tool $*"
IFS= read -r response < "\${key//\\//_}"
printf '%s\\n' "$response"
`
for (const tool of ['git', 'crane', 'regctl']) writeFileSync(join(tools, tool), executable, { mode: 0o700 })

const run = (mutate: (registry: Registry) => void = () => {}, overrides: Record<string, string> = {}) => {
  const directory = mkdtempSync(join(tmpdir(), 'bayn-cohort-preparation-'))
  const registry: Registry = { tags: {}, configs: {}, indexDigests: {}, checkout: source }
  for (const [member, name] of names.entries()) {
    registry.indexDigests[image(name)] = indexDigest(member)
    for (const [arch, architecture] of architectures.entries()) {
      registry.tags[`${image(name)}:sha-${source}-${architecture}`] = childDigest(member, arch)
      registry.configs[`${image(name)}@${childDigest(member, arch)}`] = config(architecture)
    }
  }
  mutate(registry)

  // Exercise the actual preparation and OCI CLIs. PATH exposes only these disposable executables.
  const replies = new Map<string, unknown>([
    ['git rev-parse HEAD', registry.checkout],
    ['git show -s --format=%cI HEAD', timestamp],
  ])
  for (const [ref, value] of Object.entries(registry.tags)) replies.set(`crane digest ${ref}`, value)
  for (const [ref, value] of Object.entries(registry.configs)) replies.set(`crane config ${ref}`, value)
  for (const [member, name] of names.entries()) {
    const repository = image(name)
    const tag = `${repository}:sha-${source}`
    const digest = registry.indexDigests[repository]
    const manifest = {
      manifests: architectures.map((architecture, arch) => ({
        digest: childDigest(member, arch),
        platform: { os: 'linux', architecture },
      })),
      annotations: {
        'ai.proompteng.github-actions-build-conclusion': 'success',
        'ai.proompteng.github-actions-run-id': '123456',
        'org.opencontainers.image.revision': source,
        'org.opencontainers.image.source': 'https://github.com/proompteng/lab',
      },
    }
    if (registry.failIndex !== repository) replies.set(`regctl index create ${tag}`, 'ok')
    replies.set(`crane digest ${tag}`, digest)
    replies.set(`crane manifest ${tag}`, manifest)
    const pinned: { manifests: unknown[]; annotations: Record<string, string> } = structuredClone(manifest)
    if (registry.pinnedAnnotationMutation?.image === repository)
      pinned.annotations[registry.pinnedAnnotationMutation.key] = 'mismatched'
    if (registry.corruptPinnedIndex === repository)
      pinned.manifests[0] = { ...manifest.manifests[0], digest: `sha256:${'f'.repeat(64)}` }
    if (registry.pinnedDescriptorMutation?.image === repository) {
      switch (registry.pinnedDescriptorMutation.kind) {
        case 'extra':
          pinned.manifests.push({ digest: `sha256:${'f'.repeat(64)}` })
          break
        case 'missing':
          pinned.manifests.pop()
          break
        case 'duplicate':
          pinned.manifests[1] = pinned.manifests[0]
          break
      }
    }
    replies.set(`crane manifest ${repository}@${digest}`, pinned)
  }

  try {
    for (const [command, reply] of replies) {
      writeFileSync(
        join(directory, command.replaceAll('/', '_')),
        `${typeof reply === 'string' ? reply : JSON.stringify(reply)}\n`,
      )
    }
    const output = join(directory, 'outputs')
    writeFileSync(output, 'existing_output=retained\n')
    writeFileSync(join(directory, 'calls'), '')
    const result = Bun.spawnSync([process.execPath, new URL('./prepare-image-cohort.ts', import.meta.url).pathname], {
      env: {
        PATH: tools,
        REGISTRY_DIR: directory,
        GITHUB_REPOSITORY: 'proompteng/lab',
        GITHUB_REF: 'refs/heads/main',
        GITHUB_EVENT_NAME: 'push',
        GITHUB_SHA: source,
        GITHUB_RUN_ID: '123456',
        GITHUB_OUTPUT: output,
        BAYN_BUILD_RESULT: 'success',
        RESEARCH_BUILD_RESULT: 'success',
        BROKER_FEED_BUILD_RESULT: 'success',
        ...overrides,
      },
    })
    const commands = readFileSync(join(directory, 'calls'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split(' '))
    return {
      exitCode: result.exitCode,
      stderr: result.stderr.toString(),
      commands,
      output: readFileSync(output, 'utf8'),
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

test('the CLI refuses to prepare a cohort without GITHUB_OUTPUT', () => {
  const result = Bun.spawnSync([process.execPath, new URL('./prepare-image-cohort.ts', import.meta.url).pathname], {
    env: { ...process.env, GITHUB_OUTPUT: '' },
  })
  expect(result.exitCode).not.toBe(0)
  expect(result.stderr.toString()).toContain('Bayn image cohort preparation requires GITHUB_OUTPUT')
})

test.each(['push', 'workflow_dispatch'])(
  'preflights all six images and emits the three deferred indexes for %s',
  (event) => {
    const result = run(undefined, { GITHUB_EVENT_NAME: event, CHECK_PARALLEL: 'true' })
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.output).toBe(
      `existing_output=retained\nbayn_digest=${indexDigest(0)}\nresearch_digest=${indexDigest(1)}\nbroker_feed_digest=${indexDigest(2)}\n`,
    )
    const firstWrite = result.commands.findIndex(([command]) => command === 'regctl')
    expect(
      result.commands
        .slice(0, firstWrite)
        .filter(([command, operation]) => command === 'crane' && operation === 'config'),
    ).toHaveLength(6)
    const writes = result.commands.filter(([command]) => command === 'regctl')
    expect(writes).toHaveLength(3)
    for (const [member, name] of names.entries()) {
      expect(writes).toContainEqual([
        'regctl',
        'index',
        'create',
        `${image(name)}:sha-${source}`,
        '--digest',
        childDigest(member, 0),
        '--digest',
        childDigest(member, 1),
        '--annotation',
        'ai.proompteng.github-actions-build-conclusion=success',
        '--annotation',
        'ai.proompteng.github-actions-run-id=123456',
        '--annotation',
        `org.opencontainers.image.revision=${source}`,
        '--annotation',
        'org.opencontainers.image.source=https://github.com/proompteng/lab',
      ])
      for (const [arch, architecture] of architectures.entries()) {
        expect(
          result.commands.filter(
            (command) => command.join(' ') === `crane digest ${image(name)}:sha-${source}-${architecture}`,
          ),
        ).toHaveLength(1)
        expect(result.commands).toContainEqual(['crane', 'config', `${image(name)}@${childDigest(member, arch)}`])
      }
      expect(result.commands).toContainEqual(['crane', 'manifest', `${image(name)}@${indexDigest(member)}`])
    }
    expect(
      result.commands.some(
        (command) =>
          command.includes('tag') || command.some((part) => part.includes('kargo-sha-') || part === 'latest'),
      ),
    ).toBe(false)
  },
)

const rejectedBuilds = ['BAYN_BUILD_RESULT', 'RESEARCH_BUILD_RESULT', 'BROKER_FEED_BUILD_RESULT'].flatMap((key) =>
  ['failure', 'cancelled', 'skipped', ''].map((result) => [key, result] as const),
)
test.each(rejectedBuilds)('rejects terminal build proof %s=%s before any registry access', (key, value) => {
  const result = run(undefined, { [key]: value })
  expect(result.exitCode).not.toBe(0)
  expect(result.commands).toEqual([])
  expect(result.output).toBe('existing_output=retained\n')
})

test.each([
  ['GITHUB_REPOSITORY', 'other/lab'],
  ['GITHUB_REF', 'refs/heads/feature'],
  ['GITHUB_EVENT_NAME', 'pull_request'],
  ['GITHUB_EVENT_NAME', 'pull_request_target'],
  ['GITHUB_SHA', '1234'],
  ['GITHUB_RUN_ID', '0'],
  ['GITHUB_RUN_ID', ''],
] as const)('rejects publication identity %s=%s', (key, value) => {
  const result = run(undefined, { [key]: value })
  expect(result.exitCode).not.toBe(0)
  expect(result.commands).toEqual([])
  expect(result.output).toBe('existing_output=retained\n')
})

test('rejects a checkout different from the admitted source', () => {
  const result = run((state) => {
    state.checkout = '2'.repeat(40)
  })
  expect(result.exitCode).not.toBe(0)
  expect(result.commands).toEqual([['git', 'rev-parse', 'HEAD']])
  expect(result.output).toBe('existing_output=retained\n')
})

const invalidPlatforms = names.flatMap((name, member) =>
  architectures.flatMap((architecture, arch) =>
    [
      'missing-tag',
      'invalid-digest',
      'missing-config',
      'invalid-json',
      'missing-labels',
      'wrong-source',
      'wrong-time',
      'wrong-os',
      'wrong-arch',
    ].map((problem) => ({ name, member, architecture, arch, problem })),
  ),
)
test.each(invalidPlatforms)(
  'rejects $name/$architecture $problem before preparing any index',
  ({ name, member, architecture, arch, problem }) => {
    const result = run((state) => {
      const tag = `${image(name)}:sha-${source}-${architecture}`
      const reference = `${image(name)}@${childDigest(member, arch)}`
      switch (problem) {
        case 'missing-tag':
          delete state.tags[tag]
          break
        case 'invalid-digest':
          state.tags[tag] = 'sha256:invalid'
          break
        case 'missing-config':
          delete state.configs[reference]
          break
        case 'invalid-json':
          state.configs[reference] = '{'
          break
        case 'missing-labels':
          state.configs[reference] = { os: 'linux', architecture, config: {} }
          break
        case 'wrong-source':
          state.configs[reference] = config(architecture, '2'.repeat(40))
          break
        case 'wrong-time':
          state.configs[reference] = config(architecture, source, '2026-11-20T10:00:00+00:00')
          break
        case 'wrong-os':
          state.configs[reference] = { ...config(architecture), os: 'windows' }
          break
        case 'wrong-arch':
          state.configs[reference] = config(architecture === 'arm64' ? 'amd64' : 'arm64')
          break
      }
    })
    expect(result.exitCode).not.toBe(0)
    expect(result.commands.filter(([command]) => command === 'regctl')).toEqual([])
    expect(result.output).toBe('existing_output=retained\n')
  },
)

test.each([...names])('index write failure for %s emits no partial outputs or discoverable tag', (name) => {
  const result = run((state) => {
    state.failIndex = image(name)
  })
  expect(result.exitCode).not.toBe(0)
  expect(result.output).toBe('existing_output=retained\n')
  expect(result.commands.every((command) => !command.includes('tag') && !command.includes('copy'))).toBe(true)
})

test.each([...names])('binds %s child proof to the immutable returned index instead of its mutable tag', (name) => {
  const result = run((state) => {
    state.corruptPinnedIndex = image(name)
  })
  expect(result.exitCode).not.toBe(0)
  expect(result.stderr).toContain('Prepared index does not contain the verified platform digests')
  expect(result.output).toBe('existing_output=retained\n')
  expect(result.commands.every((command) => !command.includes('tag') && !command.includes('copy'))).toBe(true)
})

test.each([
  'org.opencontainers.image.source',
  'org.opencontainers.image.revision',
  'ai.proompteng.github-actions-run-id',
  'ai.proompteng.github-actions-build-conclusion',
])('rejects a mismatched %s on the pinned index even when the mutable tag is correct', (key) => {
  const result = run((state) => {
    state.pinnedAnnotationMutation = { image: image('bayn-research'), key }
  })
  expect(result.exitCode).not.toBe(0)
  expect(result.stderr).toContain('Prepared index has incorrect build provenance')
  expect(result.output).toBe('existing_output=retained\n')
  expect(result.commands.every((command) => !command.includes('tag') && !command.includes('copy'))).toBe(true)
})

test('rejects an invalid returned index digest without emitting cohort outputs', () => {
  const result = run((state) => {
    state.indexDigests[image('bayn-broker-feed')] = 'sha256:invalid'
  })
  expect(result.exitCode).not.toBe(0)
  expect(result.stderr).toContain('Missing or invalid OCI digest')
  expect(result.output).toBe('existing_output=retained\n')
})

test.each(names.flatMap((name) => (['extra', 'missing', 'duplicate'] as const).map((kind) => ({ name, kind }))))(
  'rejects a $kind descriptor in the complete immutable $name index',
  ({ name, kind }) => {
    const result = run((state) => {
      state.pinnedDescriptorMutation = { image: image(name), kind }
    })
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('Prepared index does not contain the verified platform digests')
    expect(result.output).toBe('existing_output=retained\n')
    expect(result.commands.every((command) => !command.includes('tag') && !command.includes('copy'))).toBe(true)
  },
)
