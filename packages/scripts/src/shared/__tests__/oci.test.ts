import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'bun:test'

import { __private, assertOciPlatforms, createOciIndex, inspectOciPlatforms, publishOciKargoTag } from '../oci'

const originalWhich = Bun.which
const repoRoot = new URL('../../../../../', import.meta.url)
const readRepoFile = (path: string): string => readFileSync(new URL(path, repoRoot), 'utf8')
const repoFileExists = (path: string): boolean => existsSync(new URL(path, repoRoot))
const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const expectNixListBlock = (source: string, assignment: string): string => {
  const match = source.match(new RegExp(`${escapeRegex(assignment)}\\s*=\\s*\\[([\\s\\S]*?)\\];`, 'm'))
  expect(match?.[1]).toBeDefined()
  return match?.[1] ?? ''
}
const expectNixMakeBinPathBlock = (source: string, assignment: string): string => {
  const match = source.match(
    new RegExp(`${escapeRegex(assignment)}\\s*=\\s*lib\\.makeBinPath\\s*\\[([\\s\\S]*?)\\];`, 'm'),
  )
  expect(match?.[1]).toBeDefined()
  return match?.[1] ?? ''
}

const atticWorkflow = readRepoFile('.github/workflows/attic-build-push.yaml')
const atticDeployment = readRepoFile('argocd/applications/attic/deployment.yaml')
const atticGcCronJob = readRepoFile('argocd/applications/attic/gc-cronjob.yaml')
const productApplicationSet = readRepoFile('argocd/applicationsets/product.yaml')
const flake = readRepoFile('flake.nix')
const inspectOciArchiveScript = readRepoFile('nix/oci-inspect-archive.sh')
const ociReleaseContractScript = readRepoFile('nix/oci-release-contract.sh')
const ciRunTimedScript = readRepoFile('nix/ci-run-timed.sh')
const ciNixOciSummaryScript = readRepoFile('nix/ci-nix-oci-summary.sh')
const nixOciWorkflow = readRepoFile('.github/workflows/nix-oci-build-common.yml')
const manualDockerWorkflow = readRepoFile('.github/workflows/manual-docker-build-push.yaml')
const productNixWorkflow = readRepoFile('.github/workflows/product-nix-images.yml')
const bunWorkspaceServiceModule = readRepoFile('nix/images/bun-workspace-service.nix')
const agentsBuildWorkflow = readRepoFile('.github/workflows/agents-build-push.yml')
const agentsBuildJobs = (
  Bun.YAML.parse(agentsBuildWorkflow) as {
    jobs: Record<string, { steps?: { id?: string; run?: string }[] }>
  }
).jobs
const agentsCiWorkflow = readRepoFile('.github/workflows/agents-ci.yml')
const arcRunnerBuildWorkflow = readRepoFile('.github/workflows/arc-runner-build-push.yml')
const jangarBuildWorkflow = readRepoFile('.github/workflows/jangar-build-push.yaml')
const jangarPostDeployVerifyWorkflow = readRepoFile('.github/workflows/jangar-post-deploy-verify.yml')
const symphonyBuildWorkflow = readRepoFile('.github/workflows/symphony-build-push.yaml')
const symphonyPostDeployVerifyWorkflow = readRepoFile('.github/workflows/symphony-post-deploy-verify.yml')
const symphonyCiWorkflow = readRepoFile('.github/workflows/symphony-ci.yml')
const symphonyReleaseMetadataScript = readRepoFile('packages/scripts/src/symphony/resolve-release-metadata.ts')
const jangarReleaseMetadataScript = readRepoFile('packages/scripts/src/jangar/resolve-release-metadata.ts')
const sagBuildWorkflow = readRepoFile('.github/workflows/sag-build-push.yaml')
const sagPostDeployVerifyWorkflow = readRepoFile('.github/workflows/sag-post-deploy-verify.yml')
const torghutBuildWorkflow = readRepoFile('.github/workflows/torghut-build-push.yaml')
const torghutTaBuildWorkflow = readRepoFile('.github/workflows/torghut-ta-build-push.yaml')
const torghutWsBuildWorkflow = readRepoFile('.github/workflows/torghut-ws-build-push.yaml')
const torghutHyperliquidFeedBuildWorkflow = readRepoFile('.github/workflows/torghut-hyperliquid-feed-build-push.yaml')
const torghutCiWorkflow = readRepoFile('.github/workflows/torghut-ci.yml')
const oiratWorkflow = readRepoFile('.github/workflows/oirat-ci.yml')
const bumbaWorkflow = readRepoFile('.github/workflows/bumba-ci.yml')
const froussardWorkflow = readRepoFile('.github/workflows/froussard-ci.yml')
const headlampWorkflow = readRepoFile('.github/workflows/headlamp-ci.yml')
const signalPublisherBuildWorkflow = readRepoFile('.github/workflows/signal-publisher-build-push.yml')
const headlampValues = readRepoFile('argocd/applications/headlamp/values.yaml')
const headlampStaticCopyPatch = readRepoFile('services/headlamp/patches/0004-static-copy-writable.patch')
const froussardKnativeService = readRepoFile('argocd/applications/froussard/knative-service.yaml')
const appImageModule = readRepoFile('nix/images/app.nix')
const productImageModules = [
  readRepoFile('nix/images/docs.nix'),
  readRepoFile('nix/images/olden.nix'),
  readRepoFile('nix/images/proompteng.nix'),
  readRepoFile('nix/images/synthesis.nix'),
]
const allNixImageModules = readdirSync(new URL('nix/images/', repoRoot))
  .filter((name) => name.endsWith('.nix'))
  .map((name) => [name, readRepoFile(`nix/images/${name}`)] as const)
const symphonyImageModule = readRepoFile('nix/images/symphony.nix')
const sagImageModule = readRepoFile('nix/images/sag.nix')
const jangarImageModule = readRepoFile('nix/images/jangar.nix')
const bumbaImageModule = readRepoFile('nix/images/bumba.nix')
const headlampImageModule = readRepoFile('nix/images/headlamp.nix')
const torghutImageModule = readRepoFile('nix/images/torghut.nix')
const torghutTaImageModule = readRepoFile('nix/images/torghut-ta.nix')
const torghutWsImageModule = readRepoFile('nix/images/torghut-ws.nix')
const torghutHyperliquidFeedImageModule = readRepoFile('nix/images/torghut-hyperliquid-feed.nix')
const agentsImageModule = readRepoFile('nix/images/agents.nix')
const openaiCodexCliModule = readRepoFile('nix/images/openai-codex-cli.nix')
const oiratBuildScript = readRepoFile('packages/scripts/src/oirat/build-image.ts')
const bumbaBuildScript = readRepoFile('packages/scripts/src/bumba/build-image.ts')
const atticBuildScript = readRepoFile('packages/scripts/src/attic/build-image.ts')
const froussardBuildScript = readRepoFile('packages/scripts/src/froussard/build-image.ts')
const headlampBuildScript = readRepoFile('packages/scripts/src/headlamp/build-image.ts')
const symphonyBuildScript = readRepoFile('packages/scripts/src/symphony/build-image.ts')
const sagBuildScript = readRepoFile('packages/scripts/src/sag/build-image.ts')
const jangarBuildScript = readRepoFile('packages/scripts/src/jangar/build-image.ts')
const agentsBuildScript = readRepoFile('packages/scripts/src/agents/build-image.ts')
const torghutBuildScript = readRepoFile('packages/scripts/src/torghut/build-image.ts')
const torghutImageBuildersScript = readRepoFile('packages/scripts/src/torghut/image-builders.ts')
const torghutWsBuildScript = readRepoFile('packages/scripts/src/torghut/build-ws-image.ts')
const torghutTaBuildScript = readRepoFile('packages/scripts/src/torghut/build-ta-image.ts')
const torghutHyperliquidFeedBuildScript = readRepoFile('packages/scripts/src/torghut/build-hyperliquid-feed-image.ts')
const productBuildScripts = [
  readRepoFile('packages/scripts/src/app/build-image.ts'),
  readRepoFile('packages/scripts/src/docs/build-image.ts'),
  readRepoFile('packages/scripts/src/proompteng/build-image.ts'),
  readRepoFile('packages/scripts/src/olden/build-image.ts'),
  readRepoFile('packages/scripts/src/synthesis/build-image.ts'),
]
const nixOciDeployScript = readRepoFile('packages/scripts/src/shared/nix-oci-deploy.ts')
const nixOciPlanScript = readRepoFile('packages/scripts/src/shared/nix-oci.ts')
const ociPushScript = readRepoFile('nix/oci-push.sh')
const nixImageHelperInputs = [
  'nix/cache-push.sh',
  'nix/ci-nix-oci-summary.sh',
  'nix/ci-run-timed.sh',
  'nix/oci-inspect-archive.sh',
  'nix/oci-push.sh',
]

afterEach(() => {
  __private.setSpawnSync()
  __private.setSleepSync()
  Bun.which = originalWhich
})

const spawnResult = (exitCode: number, stdout = '', stderr = '') =>
  ({
    exitCode,
    stdout: Buffer.from(stdout),
    stderr: Buffer.from(stderr),
  }) as ReturnType<typeof Bun.spawnSync>

const manifestList = JSON.stringify({
  schemaVersion: 2,
  manifests: [
    {
      digest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      platform: { os: 'linux', architecture: 'amd64' },
    },
    {
      digest: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      platform: { os: 'unknown', architecture: 'unknown' },
    },
    {
      digest: 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
      platform: { os: 'linux', architecture: 'arm64' },
    },
  ],
})

describe('inspectOciPlatforms', () => {
  it('reads schedulable platforms from crane manifest output', () => {
    Bun.which = ((binary: string) => (binary === 'crane' ? '/bin/crane' : null)) as typeof Bun.which
    __private.setSpawnSync(((command: Parameters<typeof Bun.spawnSync>[0]) => {
      const joined = typeof command === 'string' ? command : command.join(' ')
      if (joined === 'crane manifest registry.example/lab/example:sha') {
        return spawnResult(0, manifestList)
      }
      return spawnResult(1)
    }) as typeof Bun.spawnSync)

    expect(inspectOciPlatforms('registry.example/lab/example:sha')).toEqual([
      {
        platform: 'linux/amd64',
        digest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      },
      {
        platform: 'linux/arm64',
        digest: 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
      },
    ])
  })

  it('falls back to regctl when crane cannot read the manifest', () => {
    Bun.which = ((binary: string) =>
      binary === 'crane' || binary === 'regctl' ? `/bin/${binary}` : null) as typeof Bun.which
    __private.setSpawnSync(((command: Parameters<typeof Bun.spawnSync>[0]) => {
      const joined = typeof command === 'string' ? command : command.join(' ')
      if (joined === 'crane manifest registry.example/lab/example:sha') {
        return spawnResult(1, '', 'not found')
      }
      if (joined === 'regctl manifest get registry.example/lab/example:sha --format raw-body') {
        return spawnResult(0, manifestList)
      }
      return spawnResult(1)
    }) as typeof Bun.spawnSync)

    expect(inspectOciPlatforms('registry.example/lab/example:sha').map((entry) => entry.platform)).toEqual([
      'linux/amd64',
      'linux/arm64',
    ])
  })

  it('reads the platform from single-architecture manifests', () => {
    Bun.which = ((binary: string) => (binary === 'crane' ? '/bin/crane' : null)) as typeof Bun.which
    __private.setSpawnSync(((command: Parameters<typeof Bun.spawnSync>[0]) => {
      const joined = typeof command === 'string' ? command : command.join(' ')
      if (joined === 'crane manifest registry.example/lab/example:sha') {
        return spawnResult(
          0,
          JSON.stringify({
            schemaVersion: 2,
            config: {
              digest: 'sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
            },
          }),
        )
      }
      if (joined === 'crane digest registry.example/lab/example:sha') {
        return spawnResult(0, 'sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee')
      }
      if (joined === 'crane config registry.example/lab/example:sha') {
        return spawnResult(0, JSON.stringify({ os: 'linux', architecture: 'arm64' }))
      }
      return spawnResult(1)
    }) as typeof Bun.spawnSync)

    expect(inspectOciPlatforms('registry.example/lab/example:sha')).toEqual([
      {
        platform: 'linux/arm64',
        digest: 'sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
      },
    ])
  })

  it('falls back to regctl for single-architecture image digest and config reads', () => {
    Bun.which = ((binary: string) =>
      binary === 'crane' || binary === 'regctl' ? `/bin/${binary}` : null) as typeof Bun.which
    __private.setSpawnSync(((command: Parameters<typeof Bun.spawnSync>[0]) => {
      const joined = typeof command === 'string' ? command : command.join(' ')
      if (joined === 'crane manifest registry.example/lab/example:sha') {
        return spawnResult(1, '', 'not found')
      }
      if (joined === 'regctl manifest get registry.example/lab/example:sha --format raw-body') {
        return spawnResult(
          0,
          JSON.stringify({
            schemaVersion: 2,
            config: {
              digest: 'sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
            },
          }),
        )
      }
      if (joined === 'crane digest registry.example/lab/example:sha') {
        return spawnResult(1, '', 'not found')
      }
      if (joined === 'regctl image digest registry.example/lab/example:sha') {
        return spawnResult(0, 'sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee')
      }
      if (joined === 'crane config registry.example/lab/example:sha') {
        return spawnResult(1, '', 'not found')
      }
      if (joined === 'regctl image inspect registry.example/lab/example:sha') {
        return spawnResult(0, JSON.stringify({ os: 'linux', architecture: 'amd64' }))
      }
      return spawnResult(1)
    }) as typeof Bun.spawnSync)

    expect(inspectOciPlatforms('registry.example/lab/example:sha')).toEqual([
      {
        platform: 'linux/amd64',
        digest: 'sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
      },
    ])
  })
})

describe('assertOciPlatforms', () => {
  it('fails when a required platform is missing', () => {
    Bun.which = ((binary: string) => (binary === 'crane' ? '/bin/crane' : null)) as typeof Bun.which
    __private.setSpawnSync(((command: Parameters<typeof Bun.spawnSync>[0]) => {
      const joined = typeof command === 'string' ? command : command.join(' ')
      if (joined === 'crane manifest registry.example/lab/example:sha') {
        return spawnResult(
          0,
          JSON.stringify({
            manifests: [
              {
                digest: 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
                platform: { os: 'linux', architecture: 'arm64' },
              },
            ],
          }),
        )
      }
      return spawnResult(1)
    }) as typeof Bun.spawnSync)

    expect(() => assertOciPlatforms('registry.example/lab/example:sha', ['linux/amd64', 'linux/arm64'])).toThrow(
      'missing required platform(s): linux/amd64',
    )
  })
})

describe('createOciIndex', () => {
  it('creates an index, publishes latest, and immutably aliases the verified digest for Kargo', () => {
    const calls: string[] = []
    const kargoTag = `kargo-sha-${'1'.repeat(40)}-run-123456`
    const kargoReference = `registry.example/lab/example:${kargoTag}`
    const annotations = {
      'ai.proompteng.github-actions-build-conclusion': 'success',
      'ai.proompteng.github-actions-run-id': '123456',
    }
    let annotationsApplied = false
    let kargoTagCreated = false
    Bun.which = ((binary: string) =>
      binary === 'crane' || binary === 'regctl' ? `/bin/${binary}` : null) as typeof Bun.which
    __private.setSpawnSync(((command: Parameters<typeof Bun.spawnSync>[0]) => {
      const joined = typeof command === 'string' ? command : command.join(' ')
      calls.push(joined)

      if (joined === 'crane digest registry.example/lab/example:sha-123-amd64') {
        return spawnResult(0, 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
      }
      if (joined === 'crane digest registry.example/lab/example:sha-123-arm64') {
        return spawnResult(0, 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc')
      }
      if (
        joined ===
        'regctl index create registry.example/lab/example:sha-123 --digest sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa --digest sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc --annotation ai.proompteng.github-actions-build-conclusion=success --annotation ai.proompteng.github-actions-run-id=123456'
      ) {
        annotationsApplied = true
        return spawnResult(0)
      }
      if (joined === 'crane tag registry.example/lab/example:sha-123 latest') {
        return spawnResult(0)
      }
      if (joined === 'crane digest registry.example/lab/example:sha-123') {
        return spawnResult(0, 'sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd')
      }
      if (joined === 'crane manifest registry.example/lab/example:sha-123') {
        return spawnResult(
          0,
          JSON.stringify({ ...JSON.parse(manifestList), annotations: annotationsApplied ? annotations : {} }),
        )
      }
      if (joined === `crane digest ${kargoReference}`) {
        return kargoTagCreated
          ? spawnResult(0, 'sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd')
          : spawnResult(1, '', 'MANIFEST_UNKNOWN: manifest unknown')
      }
      if (joined === `crane tag registry.example/lab/example:sha-123 ${kargoTag}`) {
        kargoTagCreated = true
        return spawnResult(0)
      }
      return spawnResult(1, '', `unexpected call: ${joined}`)
    }) as typeof Bun.spawnSync)

    const result = createOciIndex({
      image: 'registry.example/lab/example',
      tag: 'sha-123',
      latest: true,
      kargoTag,
      annotations,
      archTags: [
        { platform: 'linux/amd64', tag: 'sha-123-amd64' },
        { platform: 'linux/arm64', tag: 'sha-123-arm64' },
      ],
    })

    expect(result).toMatchObject({
      image: 'registry.example/lab/example',
      tag: 'sha-123',
      reference: 'registry.example/lab/example@sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
      digest: 'sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
    })
    expect(result.platformDigests).toHaveLength(2)
    expect(annotationsApplied).toBe(true)
    expect(calls.some((call) => call.startsWith('crane mutate '))).toBe(false)
    expect(calls).toContain('crane tag registry.example/lab/example:sha-123 latest')
    expect(calls).toContain(`crane digest ${kargoReference}`)
    expect(calls).toContain(`crane tag registry.example/lab/example:sha-123 ${kargoTag}`)
  })

  it('prepares an exact receipt index without exposing its deferred Kargo tag', () => {
    const calls: string[] = []
    const sourceSha = '1'.repeat(40)
    const runId = '123456'
    const kargoTag = `kargo-sha-${sourceSha}-run-${runId}`
    const digest = 'sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd'
    const annotations = {
      'ai.proompteng.github-actions-build-conclusion': 'success',
      'ai.proompteng.github-actions-run-id': runId,
      'org.opencontainers.image.revision': sourceSha,
      'org.opencontainers.image.source': 'https://github.com/proompteng/lab',
    }
    const receiptReference = `registry.example/lab/example:receipt-${kargoTag}`
    Bun.which = ((binary: string) =>
      binary === 'crane' || binary === 'regctl' ? `/bin/${binary}` : null) as typeof Bun.which
    __private.setSpawnSync(((command: Parameters<typeof Bun.spawnSync>[0]) => {
      const joined = typeof command === 'string' ? command : command.join(' ')
      calls.push(joined)
      if (joined.startsWith(`regctl index create ${receiptReference} `)) {
        return spawnResult(0)
      }
      if (joined === `crane manifest ${receiptReference}`) {
        return spawnResult(0, JSON.stringify({ ...JSON.parse(manifestList), annotations }))
      }
      if (joined === `crane digest ${receiptReference}`) {
        return spawnResult(0, digest)
      }
      return spawnResult(1, '', `unexpected call: ${joined}`)
    }) as typeof Bun.spawnSync)

    const result = createOciIndex({
      image: 'registry.example/lab/example',
      tag: `receipt-${kargoTag}`,
      archTags: [
        {
          platform: 'linux/amd64',
          tag: 'registry.example/lab/example@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        },
        {
          platform: 'linux/arm64',
          tag: 'registry.example/lab/example@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
        },
      ],
      annotations,
      kargoTag,
      deferKargoTag: true,
    })

    expect(result.reference).toBe(`registry.example/lab/example@${digest}`)
    expect(calls.some((call) => call.includes(`example:${kargoTag}`))).toBe(false)
    expect(calls.some((call) => call.startsWith('crane tag '))).toBe(false)
  })

  it('publishes only a validated exact receipt digest under an immutable Kargo tag', () => {
    const calls: string[] = []
    const sourceSha = '1'.repeat(40)
    const runId = '123456'
    const kargoTag = `kargo-sha-${sourceSha}-run-${runId}`
    const digest = 'sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd'
    const reference = `registry.example/lab/example@${digest}`
    const kargoReference = `registry.example/lab/example:${kargoTag}`
    const annotations = {
      'ai.proompteng.github-actions-build-conclusion': 'success',
      'ai.proompteng.github-actions-run-id': runId,
      'org.opencontainers.image.revision': sourceSha,
      'org.opencontainers.image.source': 'https://github.com/proompteng/lab',
    }
    let published = false
    Bun.which = ((binary: string) => (binary === 'crane' ? '/bin/crane' : null)) as typeof Bun.which
    __private.setSpawnSync(((command: Parameters<typeof Bun.spawnSync>[0]) => {
      const joined = typeof command === 'string' ? command : command.join(' ')
      calls.push(joined)
      if (joined === `crane digest ${reference}`) {
        return spawnResult(0, digest)
      }
      if (joined === `crane manifest ${reference}`) {
        return spawnResult(0, JSON.stringify({ ...JSON.parse(manifestList), annotations }))
      }
      if (joined === `crane digest ${kargoReference}`) {
        return published ? spawnResult(0, digest) : spawnResult(1, '', 'MANIFEST_UNKNOWN: manifest unknown')
      }
      if (joined === `crane tag ${reference} ${kargoTag}`) {
        published = true
        return spawnResult(0)
      }
      return spawnResult(1, '', `unexpected call: ${joined}`)
    }) as typeof Bun.spawnSync)

    expect(
      publishOciKargoTag({
        image: 'registry.example/lab/example',
        reference,
        kargoTag,
      }),
    ).toMatchObject({ reference, digest, tag: kargoTag })
    expect(published).toBe(true)
    expect(calls).toContain(`crane tag ${reference} ${kargoTag}`)
  })

  it('refuses to publish a receipt digest without complete source provenance', () => {
    const sourceSha = '1'.repeat(40)
    const runId = '123456'
    const digest = 'sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd'
    const reference = `registry.example/lab/example@${digest}`
    Bun.which = ((binary: string) => (binary === 'crane' ? '/bin/crane' : null)) as typeof Bun.which
    __private.setSpawnSync(((command: Parameters<typeof Bun.spawnSync>[0]) => {
      const joined = typeof command === 'string' ? command : command.join(' ')
      if (joined === `crane digest ${reference}`) {
        return spawnResult(0, digest)
      }
      if (joined === `crane manifest ${reference}`) {
        return spawnResult(
          0,
          JSON.stringify({
            ...JSON.parse(manifestList),
            annotations: {
              'ai.proompteng.github-actions-build-conclusion': 'success',
              'ai.proompteng.github-actions-run-id': runId,
              'org.opencontainers.image.revision': sourceSha,
            },
          }),
        )
      }
      return spawnResult(1, '', `unexpected call: ${joined}`)
    }) as typeof Bun.spawnSync)

    expect(() =>
      publishOciKargoTag({
        image: 'registry.example/lab/example',
        reference,
        kargoTag: `kargo-sha-${sourceSha}-run-${runId}`,
      }),
    ).toThrow('missing org.opencontainers.image.source')
  })

  it('requires receipt annotations and the immutable Kargo tag to identify the same Actions run', () => {
    const options = {
      image: 'registry.example/lab/example',
      tag: 'sha-123',
      archTags: [{ platform: 'linux/amd64', tag: 'sha-123-amd64' }],
      annotations: {
        'ai.proompteng.github-actions-build-conclusion': 'success',
        'ai.proompteng.github-actions-run-id': '123456',
      },
    }

    expect(() =>
      createOciIndex({
        ...options,
        kargoTag: `kargo-sha-${'1'.repeat(40)}`,
      }),
    ).toThrow('receipt annotations require a run-qualified immutable Kargo tag')
    expect(() =>
      createOciIndex({
        ...options,
        kargoTag: `kargo-sha-${'1'.repeat(40)}-run-654321`,
      }),
    ).toThrow('does not match OCI build receipt run ID')
    expect(() =>
      createOciIndex({
        image: options.image,
        tag: options.tag,
        archTags: options.archTags,
        kargoTag: `kargo-sha-${'1'.repeat(40)}-run-123456`,
      }),
    ).toThrow('requires OCI build receipt annotations')
  })

  it('fails closed when an existing Kargo tag cannot be inspected', () => {
    Bun.which = ((binary: string) =>
      binary === 'crane' || binary === 'regctl' ? `/bin/${binary}` : null) as typeof Bun.which
    __private.setSpawnSync(((command: Parameters<typeof Bun.spawnSync>[0]) => {
      const joined = typeof command === 'string' ? command : command.join(' ')
      if (joined.startsWith('crane digest registry.example/lab/example:sha-123-')) {
        return spawnResult(0, 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
      }
      if (joined.startsWith('regctl index create ')) {
        return spawnResult(0)
      }
      if (joined === 'crane digest registry.example/lab/example:sha-123') {
        return spawnResult(0, 'sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd')
      }
      if (joined === 'crane manifest registry.example/lab/example:sha-123') {
        return spawnResult(0, manifestList)
      }
      if (joined.startsWith('crane digest registry.example/lab/example:kargo-sha-')) {
        return spawnResult(1, '', 'denied: authorization required')
      }
      return spawnResult(1, '', `unexpected call: ${joined}`)
    }) as typeof Bun.spawnSync)

    expect(() =>
      createOciIndex({
        image: 'registry.example/lab/example',
        tag: 'sha-123',
        kargoTag: `kargo-sha-${'2'.repeat(40)}`,
        archTags: [
          { platform: 'linux/amd64', tag: 'sha-123-amd64' },
          { platform: 'linux/arm64', tag: 'sha-123-arm64' },
        ],
      }),
    ).toThrow('Unable to inspect immutable OCI tag')
  })

  it('retries confirmed HAProxy 405 write freezes on lab registry index and tag publishes', () => {
    const image = 'registry.ide-newton.ts.net/lab/bayn'
    const sourceSha = '1'.repeat(40)
    const runId = '123456'
    const tag = `sha-${sourceSha}`
    const kargoTag = `kargo-sha-${sourceSha}-run-${runId}`
    const digest = 'sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd'
    const reference = `${image}:${tag}`
    const kargoReference = `${image}:${kargoTag}`
    const annotations = {
      'ai.proompteng.github-actions-build-conclusion': 'success',
      'ai.proompteng.github-actions-run-id': runId,
      'org.opencontainers.image.revision': sourceSha,
      'org.opencontainers.image.source': 'https://github.com/proompteng/lab',
    }
    const sleeps: number[] = []
    const attempts = { index: 0, latest: 0, kargo: 0 }
    let kargoPublished = false

    Bun.which = ((binary: string) =>
      binary === 'crane' || binary === 'regctl' ? `/bin/${binary}` : null) as typeof Bun.which
    __private.setSleepSync(((ms: number) => {
      sleeps.push(ms)
    }) as typeof Bun.sleepSync)
    __private.setSpawnSync(((command: Parameters<typeof Bun.spawnSync>[0]) => {
      const joined = typeof command === 'string' ? command : command.join(' ')
      if (joined === `crane digest ${image}:${tag}-amd64`) {
        return spawnResult(0, 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
      }
      if (joined === `crane digest ${image}:${tag}-arm64`) {
        return spawnResult(0, 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc')
      }
      if (joined.startsWith(`regctl index create ${reference} `)) {
        attempts.index += 1
        if (attempts.index === 1) {
          return spawnResult(
            1,
            '',
            `failed to put manifest ${reference}: request failed: unexpected http status code: Method Not Allowed [http 405]: <html><body><h1>405 Method Not Allowed</h1>\nA request was made of a resource using a request method not supported by that resource.\n</body></html>`,
          )
        }
        return spawnResult(0)
      }
      if (joined === `crane manifest ${reference}`) {
        return spawnResult(0, JSON.stringify({ ...JSON.parse(manifestList), annotations }))
      }
      if (joined === `crane tag ${reference} latest`) {
        attempts.latest += 1
        if (attempts.latest === 1) {
          return spawnResult(
            1,
            '',
            `Error: PUT https://registry.ide-newton.ts.net/v2/lab/bayn/manifests/latest: unexpected status code 405 Method Not Allowed: <html><body><h1>405 Method Not Allowed</h1>\nA request was made of a resource using a request method not supported by that resource.\n</body></html>`,
          )
        }
        return spawnResult(0)
      }
      if (joined === `crane digest ${reference}`) {
        return spawnResult(0, digest)
      }
      if (joined === `crane digest ${kargoReference}`) {
        return kargoPublished ? spawnResult(0, digest) : spawnResult(1, '', 'MANIFEST_UNKNOWN: manifest unknown')
      }
      if (joined === `crane tag ${reference} ${kargoTag}`) {
        attempts.kargo += 1
        if (attempts.kargo === 1) {
          return spawnResult(
            1,
            '',
            `Error: PUT https://registry.ide-newton.ts.net/v2/lab/bayn/manifests/${kargoTag}: unexpected status code 405 Method Not Allowed: <html><body><h1>405 Method Not Allowed</h1>\nA request was made of a resource using a request method not supported by that resource.\n</body></html>`,
          )
        }
        kargoPublished = true
        return spawnResult(0)
      }
      return spawnResult(1, '', `unexpected call: ${joined}`)
    }) as typeof Bun.spawnSync)

    const result = createOciIndex({
      image,
      tag,
      latest: true,
      kargoTag,
      annotations,
      archTags: [
        { platform: 'linux/amd64', tag: `${tag}-amd64` },
        { platform: 'linux/arm64', tag: `${tag}-arm64` },
      ],
    })

    expect(result.digest).toBe(digest)
    expect(attempts).toEqual({ index: 2, latest: 2, kargo: 2 })
    expect(sleeps).toEqual([15_000, 15_000, 15_000])
  })

  it('caps persistent write-freeze retries and never retries non-maintenance failures in oci.ts', () => {
    const labImage = 'registry.ide-newton.ts.net/lab/bayn'
    const persistentSleeps: number[] = []
    let persistentAttempts = 0

    Bun.which = ((binary: string) =>
      binary === 'crane' || binary === 'regctl' ? `/bin/${binary}` : null) as typeof Bun.which
    __private.setSleepSync(((ms: number) => {
      persistentSleeps.push(ms)
    }) as typeof Bun.sleepSync)
    __private.setSpawnSync(((command: Parameters<typeof Bun.spawnSync>[0]) => {
      const joined = typeof command === 'string' ? command : command.join(' ')
      if (joined.startsWith(`regctl index create ${labImage}:sha-123 `)) {
        persistentAttempts += 1
        return spawnResult(
          1,
          '',
          `failed to put manifest ${labImage}:sha-123: request failed: unexpected http status code: Method Not Allowed [http 405]: <html><body><h1>405 Method Not Allowed</h1>`,
        )
      }
      return spawnResult(1, '', `unexpected call: ${joined}`)
    }) as typeof Bun.spawnSync)

    expect(() =>
      createOciIndex({
        image: labImage,
        tag: 'sha-123',
        archTags: [{ platform: 'linux/amd64', tag: `${labImage}@sha256:${'a'.repeat(64)}` }],
      }),
    ).toThrow('405 Method Not Allowed')
    expect(persistentAttempts).toBe(8)
    expect(persistentSleeps).toEqual([15_000, 30_000, 45_000, 60_000, 60_000, 60_000, 60_000])

    for (const scenario of [
      {
        image: labImage,
        exitCode: 1,
        stderr: `failed to put manifest ${labImage}:sha-123: request failed: unexpected http status code: Method Not Allowed [http 405]: {"errors":[{"code":"UNSUPPORTED"}]}`,
      },
      {
        image: labImage,
        exitCode: 1,
        stderr: `failed to put manifest ${labImage}:sha-123: request failed: unexpected http status code: Service Unavailable [http 503]`,
      },
      {
        image: 'registry.example/lab/bayn',
        exitCode: 1,
        stderr:
          'failed to put manifest registry.example/lab/bayn:sha-123: request failed: unexpected http status code: Method Not Allowed [http 405]: <html><body><h1>405 Method Not Allowed</h1>',
      },
      {
        image: labImage,
        exitCode: 2,
        stderr: `failed to put manifest ${labImage}:sha-123: request failed: unexpected http status code: Method Not Allowed [http 405]: <html><body><h1>405 Method Not Allowed</h1>`,
      },
    ]) {
      const sleeps: number[] = []
      let attempts = 0
      __private.setSleepSync(((ms: number) => {
        sleeps.push(ms)
      }) as typeof Bun.sleepSync)
      __private.setSpawnSync((() => {
        attempts += 1
        return spawnResult(scenario.exitCode, '', scenario.stderr)
      }) as typeof Bun.spawnSync)

      expect(() =>
        createOciIndex({
          image: scenario.image,
          tag: 'sha-123',
          archTags: [{ platform: 'linux/amd64', tag: `${scenario.image}@sha256:${'a'.repeat(64)}` }],
        }),
      ).toThrow(scenario.stderr)
      expect(attempts).toBe(1)
      expect(sleeps).toEqual([])
    }
  })

  it('retries confirmed HAProxy 405 write freezes in publishOciKargoTag for the lab registry', () => {
    const image = 'registry.ide-newton.ts.net/lab/bayn'
    const sourceSha = '1'.repeat(40)
    const runId = '123456'
    const kargoTag = `kargo-sha-${sourceSha}-run-${runId}`
    const digest = 'sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd'
    const reference = `${image}@${digest}`
    const kargoReference = `${image}:${kargoTag}`
    const annotations = {
      'ai.proompteng.github-actions-build-conclusion': 'success',
      'ai.proompteng.github-actions-run-id': runId,
      'org.opencontainers.image.revision': sourceSha,
      'org.opencontainers.image.source': 'https://github.com/proompteng/lab',
    }
    const sleeps: number[] = []
    let tagAttempts = 0
    let published = false

    Bun.which = ((binary: string) => (binary === 'crane' ? '/bin/crane' : null)) as typeof Bun.which
    __private.setSleepSync(((ms: number) => {
      sleeps.push(ms)
    }) as typeof Bun.sleepSync)
    __private.setSpawnSync(((command: Parameters<typeof Bun.spawnSync>[0]) => {
      const joined = typeof command === 'string' ? command : command.join(' ')
      if (joined === `crane digest ${reference}`) return spawnResult(0, digest)
      if (joined === `crane manifest ${reference}`) {
        return spawnResult(0, JSON.stringify({ ...JSON.parse(manifestList), annotations }))
      }
      if (joined === `crane digest ${kargoReference}`) {
        return published ? spawnResult(0, digest) : spawnResult(1, '', 'MANIFEST_UNKNOWN: manifest unknown')
      }
      if (joined === `crane tag ${reference} ${kargoTag}`) {
        tagAttempts += 1
        if (tagAttempts === 1) {
          return spawnResult(
            1,
            '',
            `Error: PUT https://registry.ide-newton.ts.net/v2/lab/bayn/manifests/${kargoTag}: unexpected status code 405 Method Not Allowed: <html><body><h1>405 Method Not Allowed</h1>`,
          )
        }
        published = true
        return spawnResult(0)
      }
      return spawnResult(1, '', `unexpected call: ${joined}`)
    }) as typeof Bun.spawnSync)

    expect(publishOciKargoTag({ image, reference, kargoTag })).toMatchObject({ reference, digest, tag: kargoTag })
    expect(tagAttempts).toBe(2)
    expect(sleeps).toEqual([15_000])
  })
})

describe('nix/oci-push.sh write-freeze handling', () => {
  const repoDir = fileURLToPath(repoRoot)
  const headSha = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: repoDir }).stdout.toString().trim()
  const headTimestamp = Bun.spawnSync(['git', 'show', '-s', '--format=%cI', 'HEAD'], { cwd: repoDir })
    .stdout.toString()
    .trim()
  const digest = `sha256:${'a'.repeat(64)}`
  const image = 'registry.ide-newton.ts.net/lab/bayn'
  const tag = `sha-${headSha}-arm64`
  const reference = `${image}:${tag}`

  const runOciPush = (mode: string, extraArgs: string[] = ['--latest-tag', 'latest-arm64']) => {
    const dir = mkdtempSync(join(tmpdir(), 'nix-oci-push-'))
    try {
      const bin = join(dir, 'bin')
      const tmpDir = join(dir, 'tmp')
      const tarPath = join(dir, 'image.tar.gz')
      const callsFile = join(dir, 'calls.log')
      const sleepsFile = join(dir, 'sleeps.log')
      const githubOutput = join(dir, 'github-output')
      const stateDir = join(dir, 'state')
      mkdirSync(bin)
      mkdirSync(tmpDir)
      mkdirSync(stateDir)
      writeFileSync(tarPath, 'synthetic archive')
      writeFileSync(callsFile, '')
      writeFileSync(sleepsFile, '')
      writeFileSync(githubOutput, '')

      const realReadlink = Bun.which('readlink') ?? '/bin/readlink'
      writeFileSync(
        join(bin, 'readlink'),
        `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "-f" && "\${2:-}" == "$OCI_TEST_TAR" ]]; then
  printf '/nix/store/00000000000000000000000000000000-bayn.tar.gz\\n'
  exit 0
fi
exec "$OCI_TEST_REAL_READLINK" "$@"
`,
        { mode: 0o755 },
      )
      writeFileSync(
        join(bin, 'sleep'),
        `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$OCI_TEST_SLEEPS"
`,
        { mode: 0o755 },
      )
      writeFileSync(
        join(bin, 'skopeo'),
        `#!/usr/bin/env bash
set -euo pipefail
printf 'skopeo %s\\n' "$*" >> "$OCI_TEST_CALLS"
count_file="$OCI_TEST_STATE/skopeo"
count=0
if [[ -f "$count_file" ]]; then count="$(cat "$count_file")"; fi
count=$((count + 1))
printf '%s' "$count" > "$count_file"
case "$OCI_TEST_MODE" in
  success|stamp-and-tag-freeze|crane-mutate-persistent|crane-non-maintenance-*)
    exit 0 ;;
  observed-both-then-success)
    if [[ "$count" -eq 1 ]]; then
      printf 'time="2026-12-13T11:44:20Z" level=fatal msg="writing blob: initiating layer upload to /v2/lab/bayn/blobs/uploads/ in registry.ide-newton.ts.net: StatusCode: 405, \\"<html><body><h1>405 Method Not Allowed</h1>\\\\nA requ...\\""\\n' >&2
      exit 1
    fi
    if [[ "$count" -eq 2 ]]; then
      printf 'time="2026-12-13T11:43:39Z" level=fatal msg="writing manifest: uploading manifest %s to registry.ide-newton.ts.net/lab/bayn-broker-feed: StatusCode: 405, \\"<html><body><h1>405 Method Not Allowed</h1>\\\\nA requ...\\""\\n' "$OCI_TEST_TAG" >&2
      exit 1
    fi
    exit 0 ;;
  persistent-405)
    printf 'time="2026-12-13T11:44:20Z" level=fatal msg="writing blob: initiating layer upload to /v2/lab/bayn/blobs/uploads/ in registry.ide-newton.ts.net: StatusCode: 405, \\"<html><body><h1>405 Method Not Allowed</h1>\\\\nA requ...\\""\\n' >&2
    exit 1 ;;
  non-maintenance-json-405)
    printf 'time="2026-12-13T11:44:20Z" level=fatal msg="writing blob: initiating layer upload to /v2/lab/bayn/blobs/uploads/ in registry.ide-newton.ts.net: StatusCode: 405, \\"{\\\\\\"errors\\\\\\":[{\\\\\\"code\\\\\\":\\\\\\"UNSUPPORTED\\\\\\"}]}\\""\\n' >&2
    exit 1 ;;
  non-maintenance-403)
    printf 'time="2026-12-13T11:44:20Z" level=fatal msg="writing blob: initiating layer upload to /v2/lab/bayn/blobs/uploads/ in registry.ide-newton.ts.net: StatusCode: 403, \\"denied: requested access to the resource is denied\\""\\n' >&2
    exit 1 ;;
  non-maintenance-503)
    printf 'time="2026-12-13T11:44:20Z" level=fatal msg="writing manifest: uploading manifest %s to registry.ide-newton.ts.net/lab/bayn: StatusCode: 503, \\"<html><body><h1>503 Service Unavailable</h1>\\""\\n' "$OCI_TEST_TAG" >&2
    exit 1 ;;
  non-maintenance-status-23)
    printf 'time="2026-12-13T11:44:20Z" level=fatal msg="writing blob: initiating layer upload to /v2/lab/bayn/blobs/uploads/ in registry.ide-newton.ts.net: StatusCode: 405, \\"<html><body><h1>405 Method Not Allowed</h1>\\\\nA requ...\\""\\n' >&2
    exit 23 ;;
  *)
    printf 'unexpected skopeo mode: %s\\n' "$OCI_TEST_MODE" >&2
    exit 99 ;;
esac
`,
        { mode: 0o755 },
      )
      writeFileSync(
        join(bin, 'crane'),
        `#!/usr/bin/env bash
set -euo pipefail
subcmd="\${1:-}"
printf 'crane %s\\n' "$*" >> "$OCI_TEST_CALLS"
count_file="$OCI_TEST_STATE/crane-$subcmd"
count=0
if [[ -f "$count_file" ]]; then count="$(cat "$count_file")"; fi
count=$((count + 1))
printf '%s' "$count" > "$count_file"
case "$subcmd" in
  mutate)
    case "$OCI_TEST_MODE" in
      stamp-and-tag-freeze)
        if [[ "$count" -eq 1 ]]; then
          printf 'Error: POST https://registry.ide-newton.ts.net/v2/lab/bayn/blobs/uploads/: unexpected status code 405 Method Not Allowed: <html><body><h1>405 Method Not Allowed</h1>\\nA request was made of a resource using a request method not supported by that resource.\\n</body></html>\\n' >&2
          exit 1
        fi
        if [[ "$count" -eq 2 ]]; then
          printf 'Error: PUT https://registry.ide-newton.ts.net/v2/lab/bayn/manifests/%s: unexpected status code 405 Method Not Allowed: <html><body><h1>405 Method Not Allowed</h1>\\nA request was made of a resource using a request method not supported by that resource.\\n</body></html>\\n' "$OCI_TEST_TAG" >&2
          exit 1
        fi ;;
      crane-mutate-persistent)
        printf 'Error: PUT https://registry.ide-newton.ts.net/v2/lab/bayn/manifests/%s: unexpected status code 405 Method Not Allowed: <html><body><h1>405 Method Not Allowed</h1>\\n</body></html>\\n' "$OCI_TEST_TAG" >&2
        exit 1 ;;
      crane-non-maintenance-get-405)
        printf 'Error: GET https://registry.ide-newton.ts.net/v2/lab/bayn/manifests/%s: unexpected status code 405 Method Not Allowed: <html><body><h1>405 Method Not Allowed</h1>\\n</body></html>\\n' "$OCI_TEST_TAG" >&2
        exit 1 ;;
      crane-non-maintenance-other-host)
        printf 'Error: PUT https://other.registry.example/v2/lab/bayn/manifests/%s: unexpected status code 405 Method Not Allowed: <html><body><h1>405 Method Not Allowed</h1>\\n</body></html>\\n' "$OCI_TEST_TAG" >&2
        exit 1 ;;
      crane-non-maintenance-500)
        printf 'Error: PUT https://registry.ide-newton.ts.net/v2/lab/bayn/manifests/%s: unexpected status code 500 Internal Server Error\\n' "$OCI_TEST_TAG" >&2
        exit 1 ;;
    esac
    printf '%s@%s\\n' "$OCI_TEST_REF" "$OCI_TEST_DIGEST"
    exit 0 ;;
  config)
    rev="$OCI_TEST_SHA"
    if [[ "$OCI_TEST_MODE" == "crane-non-maintenance-bad-provenance" ]]; then
      rev="0000000000000000000000000000000000000000"
    fi
    printf '{"config":{"Labels":{"org.opencontainers.image.created":"%s","org.opencontainers.image.revision":"%s"}}}\\n' "$OCI_TEST_TS" "$rev"
    exit 0 ;;
  tag)
    if [[ "$OCI_TEST_MODE" == "stamp-and-tag-freeze" && "$count" -eq 1 ]]; then
      printf 'Error: PUT https://registry.ide-newton.ts.net/v2/lab/bayn/manifests/latest-arm64: unexpected status code 405 Method Not Allowed: <html><body><h1>405 Method Not Allowed</h1>\\n</body></html>\\n' >&2
      exit 1
    fi
    exit 0 ;;
  digest)
    printf '%s\\n' "$OCI_TEST_DIGEST"
    exit 0 ;;
  *)
    exit 99 ;;
esac
`,
        { mode: 0o755 },
      )

      const result = Bun.spawnSync(
        [
          'bash',
          'nix/oci-push.sh',
          '--image',
          image,
          '--tag',
          tag,
          '--tar',
          tarPath,
          '--source-sha',
          headSha,
          '--source-timestamp',
          headTimestamp,
          ...extraArgs,
        ],
        {
          cwd: repoDir,
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH ?? ''}`,
            TMPDIR: tmpDir,
            GITHUB_OUTPUT: githubOutput,
            REGISTRY_PASSWORD: 'synthetic-do-not-log-secret',
            OCI_TEST_MODE: mode,
            OCI_TEST_TAR: tarPath,
            OCI_TEST_REAL_READLINK: realReadlink,
            OCI_TEST_CALLS: callsFile,
            OCI_TEST_SLEEPS: sleepsFile,
            OCI_TEST_STATE: stateDir,
            OCI_TEST_TAG: tag,
            OCI_TEST_REF: reference,
            OCI_TEST_DIGEST: digest,
            OCI_TEST_SHA: headSha,
            OCI_TEST_TS: headTimestamp,
          },
        },
      )

      return {
        exitCode: result.exitCode,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
        calls: readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean),
        sleeps: readFileSync(sleepsFile, 'utf8').trim().split('\n').filter(Boolean),
        githubOutput: readFileSync(githubOutput, 'utf8'),
        remainingTmp: readdirSync(tmpDir),
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it('keeps the successful fast path unchanged with zero sleeps or extra probes', () => {
    const result = runOciPush('success')
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.sleeps).toEqual([])
    expect(result.calls.filter((call) => call.startsWith('skopeo '))).toHaveLength(1)
    expect(result.calls.filter((call) => call.startsWith('crane mutate '))).toHaveLength(1)
    expect(result.calls.filter((call) => call.startsWith('crane config '))).toHaveLength(1)
    expect(result.calls.filter((call) => call.startsWith('crane tag '))).toHaveLength(1)
    expect(result.calls.filter((call) => call.startsWith('crane digest '))).toHaveLength(1)
    expect(result.stdout).toContain(`Pushed ${reference}@${digest}.`)
    expect(result.githubOutput).toBe(`image=${image}\ntag=${tag}\ndigest=${digest}\nreference=${image}@${digest}\n`)
    expect(result.remainingTmp).toEqual([])
  })

  it('retries both observed skopeo write-freeze 405 failures then succeeds with provenance intact', () => {
    const result = runOciPush('observed-both-then-success')
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.calls.filter((call) => call.startsWith('skopeo '))).toHaveLength(3)
    expect(result.calls.filter((call) => call.startsWith('crane mutate '))).toHaveLength(1)
    expect(result.calls.filter((call) => call.startsWith('crane config '))).toHaveLength(1)
    expect(result.calls.filter((call) => call.startsWith('crane tag '))).toHaveLength(1)
    expect(result.sleeps).toEqual(['15', '30'])
    expect(result.stderr).toContain('Lab registry write gate active (HTTP 405)')
    expect(result.stderr + result.stdout).not.toContain('synthetic-do-not-log-secret')
    expect(result.githubOutput).toBe(`image=${image}\ntag=${tag}\ndigest=${digest}\nreference=${image}@${digest}\n`)
    expect(result.remainingTmp).toEqual([])
  })

  it('retries write-freeze races on stamp and latest tag without re-uploading layers', () => {
    const result = runOciPush('stamp-and-tag-freeze')
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.calls.filter((call) => call.startsWith('skopeo '))).toHaveLength(1)
    expect(result.calls.filter((call) => call.startsWith('crane mutate '))).toHaveLength(3)
    expect(result.calls.filter((call) => call.startsWith('crane config '))).toHaveLength(1)
    expect(result.calls.filter((call) => call.startsWith('crane tag '))).toHaveLength(2)
    expect(result.calls.filter((call) => call.startsWith('crane digest '))).toHaveLength(1)
    expect(result.sleeps).toEqual(['15', '30', '15'])
    expect(result.githubOutput).toBe(`image=${image}\ntag=${tag}\ndigest=${digest}\nreference=${image}@${digest}\n`)
    expect(result.remainingTmp).toEqual([])
  })

  it('caps persistent write-freeze retries on push and stamp and preserves final nonzero failure output', () => {
    const pushResult = runOciPush('persistent-405')
    expect(pushResult.exitCode).toBe(1)
    expect(pushResult.calls.filter((call) => call.startsWith('skopeo '))).toHaveLength(8)
    expect(pushResult.calls.filter((call) => call.startsWith('crane '))).toEqual([])
    expect(pushResult.sleeps).toEqual(['15', '30', '45', '60', '60', '60', '60'])
    expect(pushResult.stderr).toContain('StatusCode: 405')
    expect(pushResult.stderr).toContain('<h1>405 Method Not Allowed</h1>')
    expect(pushResult.githubOutput).toBe('')
    expect(pushResult.remainingTmp).toEqual([])

    const stampResult = runOciPush('crane-mutate-persistent')
    expect(stampResult.exitCode).toBe(1)
    expect(stampResult.calls.filter((call) => call.startsWith('skopeo '))).toHaveLength(1)
    expect(stampResult.calls.filter((call) => call.startsWith('crane mutate '))).toHaveLength(8)
    expect(stampResult.calls.filter((call) => call.startsWith('crane config '))).toEqual([])
    expect(stampResult.sleeps).toEqual(['15', '30', '45', '60', '60', '60', '60'])
    expect(stampResult.stderr).toContain('unexpected status code 405 Method Not Allowed')
    expect(stampResult.githubOutput).toBe('')
    expect(stampResult.remainingTmp).toEqual([])
  })

  it.each([
    { mode: 'non-maintenance-json-405', exitCode: 1, skopeo: 1, mutate: 0, marker: 'UNSUPPORTED' },
    { mode: 'non-maintenance-403', exitCode: 1, skopeo: 1, mutate: 0, marker: 'StatusCode: 403' },
    { mode: 'non-maintenance-503', exitCode: 1, skopeo: 1, mutate: 0, marker: 'StatusCode: 503' },
    { mode: 'non-maintenance-status-23', exitCode: 23, skopeo: 1, mutate: 0, marker: 'StatusCode: 405' },
    { mode: 'crane-non-maintenance-get-405', exitCode: 1, skopeo: 1, mutate: 1, marker: 'GET https://' },
    { mode: 'crane-non-maintenance-other-host', exitCode: 1, skopeo: 1, mutate: 1, marker: 'other.registry.example' },
    { mode: 'crane-non-maintenance-500', exitCode: 1, skopeo: 1, mutate: 1, marker: '500 Internal Server Error' },
    { mode: 'crane-non-maintenance-bad-provenance', exitCode: 1, skopeo: 1, mutate: 1, marker: '' },
  ])('does not retry non-maintenance failure $mode', ({ mode, exitCode, skopeo, mutate, marker }) => {
    const result = runOciPush(mode)
    expect(result.exitCode).toBe(exitCode)
    expect(result.sleeps).toEqual([])
    expect(result.calls.filter((call) => call.startsWith('skopeo '))).toHaveLength(skopeo)
    expect(result.calls.filter((call) => call.startsWith('crane mutate '))).toHaveLength(mutate)
    expect(result.calls.filter((call) => call.startsWith('crane tag '))).toEqual([])
    if (marker) {
      expect(result.stderr).toContain(marker)
    }
    expect(result.githubOutput).toBe('')
    expect(result.remainingTmp).toEqual([])
  })
})

describe('native OCI build workflows', () => {
  it('routes the live Attic image through real Nix OCI builds', () => {
    expect(atticWorkflow).toContain('uses: ./.github/workflows/nix-oci-build-common.yml')
    expect(atticWorkflow).toContain('package_attr: atticd-image')
    expect(atticWorkflow).not.toContain('needs: meta')
    expect(atticWorkflow).toContain('tag: sha-${{ github.sha }}')
    expect(atticWorkflow).toContain('argocd/applications/attic/**')
    expect(flake).not.toContain('facteur-image')
    expect(repoFileExists('.github/workflows/facteur-build-push.yaml')).toBe(false)
    expect(repoFileExists('nix/images/facteur.nix')).toBe(false)
  })

  it('defines ARC Nix image builds, Skopeo pushes, and OCI index publication', () => {
    expect(nixOciWorkflow).toContain('runner: arc-amd64')
    expect(nixOciWorkflow).toContain('runner: arc-arm64')
    expect(nixOciWorkflow).toContain('nix build ".#${PACKAGE_ATTR}"')
    expect(nixOciWorkflow).toContain('bash nix/oci-inspect-archive.sh "${IMAGE_TAR}"')
    expect(nixOciWorkflow).toContain('bash nix/oci-push.sh')
    expect(nixOciWorkflow).toContain('default: false')
    expect(nixOciWorkflow).toContain('--source-sha "${SOURCE_SHA}"')
    expect(nixOciWorkflow).toContain('--source-timestamp "${SOURCE_TIMESTAMP}"')
    expect(nixOciWorkflow).toContain('kargo_tag="kargo-sha-${SOURCE_SHA}"')
    expect(nixOciWorkflow).toContain('kargo_tag="${kargo_tag}-run-${GITHUB_RUN_ID}"')
    expect(nixOciWorkflow).toContain('--kargo-tag "${kargo_tag}"')
    expect(nixOciWorkflow).toContain(
      '--annotation "org.opencontainers.image.source=https://github.com/${GITHUB_REPOSITORY}"',
    )
    expect(nixOciWorkflow).toContain('--annotation "org.opencontainers.image.revision=${SOURCE_SHA}"')
    expect(nixOciWorkflow).toContain('--annotation "ai.proompteng.github-actions-run-id=${GITHUB_RUN_ID}"')
    expect(nixOciWorkflow).toContain('--annotation "ai.proompteng.github-actions-build-conclusion=${BUILD_CONCLUSION}"')
    expect(nixOciWorkflow).toContain('BUILD_CONCLUSION: ${{ needs.build-platform.result }}')
    expect(nixOciWorkflow).toContain('KARGO_TAG_INCLUDE_RUN_ID: ${{ inputs.kargo_tag_include_run_id }}')
    expect(nixOciWorkflow).toContain('kargo_tag_include_run_id:')
    expect(nixOciWorkflow).toContain('if [ "${BUILD_CONCLUSION}" != \'success\' ]; then')
    expect(nixOciWorkflow).toContain("github.ref == 'refs/heads/main'")
    expect(ociPushScript).toContain('org.opencontainers.image.created=${source_timestamp}')
    expect(ociPushScript).toContain('org.opencontainers.image.revision=${source_sha}')
    expect(ociPushScript).toContain('crane mutate "${reference}"')
    expect(ociPushScript).toContain('Source commit SHA must be a full lowercase 40-hex commit SHA')
    expect(manualDockerWorkflow).toContain('Manual OCI mirrors cannot publish reserved kargo-sha tags.')
    expect(nixOciWorkflow).toContain('publish_on_dispatch:')
    expect(nixOciWorkflow).toContain("github.event_name == 'workflow_dispatch'")
    expect(nixOciWorkflow).toContain("github.ref == 'refs/heads/main' || inputs.publish_on_dispatch")
    expect(nixOciWorkflow).toContain('bun run packages/scripts/src/shared/oci.ts create-index')
    expect(nixOciWorkflow).toContain('bun run packages/scripts/src/shared/oci.ts assert')
    expect(nixOciWorkflow).not.toContain('Prime OCI helper closures')
    expect(nixOciWorkflow).not.toContain('Push build platform helper closures to Attic')
    expect(nixOciWorkflow).toContain('Warm Nix build outputs in Attic')
    expect(nixOciWorkflow).toContain('bash nix/cache-push.sh --build ".#${PACKAGE_ATTR}"')
    expect(nixOciWorkflow).toContain("ATTIC_PUSH_BATCH_SIZE: '64'")
    expect(nixOciWorkflow).toContain('NIX_IMAGE_CACHE_WARM_TIMEOUT: 30m')
    expect(nixOciWorkflow).toContain(
      'timeout --kill-after=30s "${NIX_IMAGE_CACHE_WARM_TIMEOUT}" bash nix/cache-push.sh --build ".#${PACKAGE_ATTR}"',
    )
    expect(nixOciWorkflow).toContain(
      'Attic build output push failed for ${ARCH}; registry image push remains authoritative.',
    )
    expect(nixOciWorkflow).not.toContain('cache_paths=("${helper_paths[@]}" "${image_paths[@]}")')
    expect(nixOciWorkflow).not.toContain('nix run .#cache-push')
    expect(nixOciWorkflow).toContain(
      'bash nix/oci-release-contract.sh .artifacts/${{ inputs.image_name }}/release-contract.json',
    )
    expect(nixOciWorkflow).toContain('PLATFORM_DIGEST_AMD64: ${{ steps.oci.outputs.platform_digest_amd64 }}')
    expect(nixOciWorkflow).toContain('PLATFORM_DIGEST_ARM64: ${{ steps.oci.outputs.platform_digest_arm64 }}')
    expect(nixOciWorkflow).toContain('substituters = http://attic.attic.svc.cluster.local/lab https://cache.nixos.org/')
    expect(nixOciWorkflow).toContain('fallback = false')
    expect(nixOciWorkflow).not.toContain('fallback = true')
    expect(nixOciWorkflow).toContain('download-attempts = 3')
    expect(nixOciWorkflow).toContain('stalled-download-timeout = 60')
    expect(nixOciWorkflow).not.toContain('image_build_timeout:')
    expect(nixOciWorkflow).toContain('NIX_IMAGE_BUILD_TIMEOUT: 45m')
    expect(nixOciWorkflow).toContain('timeout --kill-after=30s "${NIX_IMAGE_BUILD_TIMEOUT}"')
    expect(nixOciWorkflow).not.toContain('build-image-${ARCH}-cache-nixos-fallback')
    expect(nixOciWorkflow).not.toContain('extra-substituters = http://attic.attic.svc.cluster.local/lab')
    expect(nixOciWorkflow).not.toContain('nix build --print-build-logs --no-link --print-out-paths "$@"')
    expect(nixOciWorkflow).not.toContain('helper_attrs=')
    expect(nixOciWorkflow).not.toContain('helper_paths')
    expect(nixOciWorkflow).not.toContain('No build-platform helper closure paths were captured.')
    expect(nixOciWorkflow).not.toContain('No index helper closure paths were captured.')
    expect(nixOciWorkflow).toContain('Start checkout timer')
    expect(nixOciWorkflow).toContain('Record checkout timing')
    expect(nixOciWorkflow).toContain('"checkout-${ARCH}"')
    expect(nixOciWorkflow).toContain('"checkout-publish-index"')
    expect(nixOciWorkflow).toContain('Start Nix setup timer')
    expect(nixOciWorkflow).toContain('Record Nix setup timing')
    expect(nixOciWorkflow).toContain('"nix-setup-${ARCH}"')
    expect(nixOciWorkflow).toContain('"nix-setup-publish-index"')
    expect(nixOciWorkflow).toContain("require-preinstalled: 'true'")
    expect(nixOciWorkflow).toContain("install-ci-toolchain: 'false'")
    expect(nixOciWorkflow).not.toContain("install-ci-toolchain: 'true'")
    expect(nixOciWorkflow).toContain('nix/ci-run-timed.sh')
    expect(nixOciWorkflow).toContain('nix/ci-nix-oci-summary.sh')
    expect(nixOciWorkflow).not.toContain('nix develop -c')
  })

  it('writes release contracts with platform digests for strict Torghut promotion', () => {
    expect(ociReleaseContractScript).toContain('PLATFORM_DIGEST_AMD64')
    expect(ociReleaseContractScript).toContain('PLATFORM_DIGEST_ARM64')
    expect(ociReleaseContractScript).toContain('platformDigests: {')
    expect(ociReleaseContractScript).toContain('"linux/amd64": $platformDigestAmd64')
    expect(ociReleaseContractScript).toContain('"linux/arm64": $platformDigestArm64')
    expect(ociReleaseContractScript).toContain('lockfileHashes: $lockfileHashes')
    expect(ociReleaseContractScript).toContain('toolVersions: $toolVersions')
    expect(ociReleaseContractScript).toContain('cacheProvenance: $cacheProvenance')
    expect(ociReleaseContractScript).toContain('timings: $timings')
    expect(ociReleaseContractScript).toContain('github-actions-logs')
    expect(ociReleaseContractScript).toContain('NIX_OCI_CONTRACT_LOG_DIRS')
    expect(ociReleaseContractScript).toContain('atticSubstitutions')
    expect(ociReleaseContractScript).toContain('cacheNixosSubstitutions')
    expect(ociReleaseContractScript).toContain('sha256sum "${lockfile}"')
    expect(ociReleaseContractScript).toContain('skopeo --version')
    expect(ociReleaseContractScript).toContain('createdAt: $createdAt')
    expect(nixOciWorkflow).toContain('Upload Nix OCI log artifact')
    expect(nixOciWorkflow).toContain('Download build-platform Nix OCI logs')
    expect(nixOciWorkflow).toContain('nix-oci-logs-${{ inputs.image_name }}-${{ matrix.arch }}')
    expect(nixOciWorkflow).toContain('NIX_OCI_CONTRACT_LOG_DIRS: .artifacts/${{ inputs.image_name }}/nix-oci-logs')
  })

  it('records real Nix OCI timing and cache-hit summaries', () => {
    expect(ciRunTimedScript).toContain('printf')
    expect(ciRunTimedScript).toContain('timings.tsv')
    expect(ciRunTimedScript).toContain('PIPESTATUS[0]')
    expect(ciNixOciSummaryScript).toContain('Attic substitutions')
    expect(ciNixOciSummaryScript).toContain('cache.nixos.org substitutions')
    expect(ciNixOciSummaryScript).toContain('Local derivation builds')
    expect(ciNixOciSummaryScript).toContain('Nix OCI Performance Contract')
    expect(ciNixOciSummaryScript).toContain('Total timed seconds')
    expect(ciNixOciSummaryScript).toContain('Cache substitutions')
    expect(ciNixOciSummaryScript).toContain('Existing image archive bytes')
    expect(ciNixOciSummaryScript).toContain('Attic upload successes')
    expect(ciNixOciSummaryScript).toContain('Attic upload failures')
    expect(ciNixOciSummaryScript).toContain('GITHUB_STEP_SUMMARY')
  })

  it('proves Nix store writes and preserves the sudo wrapper for later composite steps', () => {
    const setupNixToolchain = readRepoFile('.github/actions/setup-nix-toolchain/action.yml')

    expect(setupNixToolchain).toContain('nix store add-file "${write_probe}"')
    expect(setupNixToolchain).toContain('LAB_NIX_WRAPPER_DIR=${wrapper_dir}')
    expect(setupNixToolchain).toContain('wrapper_prefix="${LAB_NIX_WRAPPER_DIR:+${LAB_NIX_WRAPPER_DIR}:}"')
    expect(setupNixToolchain).toContain(
      'export PATH="${wrapper_prefix}${HOME}/.nix-profile/bin:/nix/var/nix/profiles/default/bin:${PATH}"',
    )
  })

  it('keeps Nix image derivations deterministic and dockerTools-backed', () => {
    for (const [name, imageModule] of allNixImageModules) {
      if (imageModule.includes('created = "now"')) {
        throw new Error(`${name} must not use impure dockerTools timestamps`)
      }
      if (imageModule.includes('docker build')) {
        throw new Error(`${name} must not emulate Dockerfile builds`)
      }
    }
    expect(
      allNixImageModules.some(([, imageModule]) => imageModule.includes('pkgs.dockerTools.buildLayeredImage')),
    ).toBe(true)
  })

  it('caps Bun workspace image layers to keep registry publishes bounded', () => {
    expect(bunWorkspaceServiceModule).toContain('maxLayers ? 24')
    expect(bunWorkspaceServiceModule).toContain('inherit maxLayers;')
  })

  it('creates writable temp directories in Bun workspace images for non-root runtime pods', () => {
    expect(bunWorkspaceServiceModule).toContain('extraCommands =')
    expect(bunWorkspaceServiceModule).toContain('mkdir -p tmp var/tmp')
    expect(bunWorkspaceServiceModule).toContain('chmod 1777 tmp var/tmp')
  })

  it('does not fan out expensive image builds on unrelated shared script changes', () => {
    for (const workflow of [
      agentsBuildWorkflow,
      arcRunnerBuildWorkflow,
      jangarBuildWorkflow,
      symphonyBuildWorkflow,
      sagBuildWorkflow,
      productNixWorkflow,
      torghutBuildWorkflow,
      headlampWorkflow,
    ]) {
      expect(workflow).not.toContain("'packages/scripts/src/shared/**'")
      expect(workflow).not.toContain('- packages/scripts/src/shared/**')
      expect(workflow).not.toContain("'packages/scripts/src/shared/nix-oci-deploy.ts'")
      expect(workflow).not.toContain("- 'nix/oci-release-contract.sh'")
    }

    expect(productNixWorkflow).not.toContain("'nix/**'")
    expect(agentsBuildWorkflow).not.toContain("'packages/scripts/src/shared/docker.ts'")
    for (const workflow of [
      oiratWorkflow,
      bumbaWorkflow,
      froussardWorkflow,
      headlampWorkflow,
      productNixWorkflow,
      agentsBuildWorkflow,
      jangarBuildWorkflow,
      symphonyBuildWorkflow,
      sagBuildWorkflow,
    ]) {
      expect(workflow).not.toContain("'package.json'")
    }
    for (const workflow of [jangarBuildWorkflow]) {
      expect(workflow).not.toContain("'packages/scripts/src/jangar/**'")
      expect(workflow).not.toContain("'packages/scripts/src/shared/docker.ts'")
      expect(workflow).not.toContain("'packages/scripts/src/shared/nix-oci-deploy.ts'")
      expect(workflow).toContain("'nix/images/jangar.nix'")
      expect(workflow).not.toContain("'nix/images/bun-workspace-service.nix'")
      expect(workflow).not.toContain("- 'nix/oci-release-contract.sh'")
    }
    expect(symphonyBuildWorkflow).not.toContain("'packages/scripts/src/symphony/**'")
    expect(symphonyBuildWorkflow).not.toContain("'packages/scripts/src/shared/cli.ts'")
    expect(symphonyBuildWorkflow).not.toContain("'packages/scripts/src/shared/git.ts'")
    expect(symphonyBuildWorkflow).not.toContain("'packages/scripts/src/shared/docker.ts'")
    expect(sagBuildWorkflow).not.toContain("'packages/scripts/src/sag/**'")
    expect(sagBuildWorkflow).not.toContain("'packages/scripts/src/shared/cli.ts'")
    expect(sagBuildWorkflow).not.toContain("'packages/scripts/src/shared/git.ts'")
    expect(sagBuildWorkflow).not.toContain("'packages/scripts/src/shared/docker.ts'")
    expect(headlampWorkflow).toContain("'argocd/applications/headlamp/**'")
    expect(headlampWorkflow).not.toContain("'docs/headlamp-setup.md'")
    expect(headlampWorkflow).not.toContain("'packages/scripts/src/headlamp/**'")
    expect(headlampWorkflow).not.toContain("'packages/scripts/src/shared/nix-oci-deploy.ts'")

    expect(symphonyReleaseMetadataScript).not.toContain('packages\\/scripts\\/src\\/symphony')
    expect(symphonyReleaseMetadataScript).not.toContain('packages\\/scripts\\/src\\/shared')
  })

  it('keeps release metadata scripts independent from build workflow files', () => {
    expect(symphonyReleaseMetadataScript).not.toContain('.github\\/workflows\\/')
    expect(symphonyReleaseMetadataScript).not.toContain('setup-nix-toolchain')
    expect(symphonyReleaseMetadataScript).not.toContain('nix\\/oci-release-contract\\.sh')
    for (const helperInput of nixImageHelperInputs) {
      expect(symphonyReleaseMetadataScript).toContain(helperInput.replaceAll('/', '\\/').replaceAll('.', '\\.'))
    }

    expect(jangarReleaseMetadataScript).not.toContain('.github\\/workflows\\/')
    expect(jangarReleaseMetadataScript).not.toContain('setup-nix-toolchain')
    expect(jangarReleaseMetadataScript).not.toContain('packages\\/scripts\\/src\\/jangar')
    expect(jangarReleaseMetadataScript).not.toContain('packages\\/scripts\\/src\\/shared')
    expect(jangarReleaseMetadataScript).not.toContain('nix\\/oci-release-contract\\.sh')
    expect(jangarReleaseMetadataScript).toContain('images\\/jangar\\.nix')
    for (const helperInput of nixImageHelperInputs) {
      expect(jangarReleaseMetadataScript).toContain(helperInput.replaceAll('/', '\\/').replaceAll('.', '\\.'))
    }
  })

  it('keeps published image metadata on full-SHA tags', () => {
    expect(jangarReleaseMetadataScript).toContain('`sha-${sourceSha}`')
    expect(jangarReleaseMetadataScript).not.toContain('sourceSha.slice(0, 8)')
    expect(symphonyReleaseMetadataScript).toContain('`sha-${sourceSha}`')
    expect(symphonyReleaseMetadataScript).not.toContain('sourceSha.slice(0, 8)')
  })

  it('does not fan out service CI on image workflow-only changes', () => {
    for (const workflow of [agentsCiWorkflow, symphonyCiWorkflow, torghutCiWorkflow]) {
      expect(workflow).not.toContain("- '.github/actions/setup-nix-toolchain/**'")
    }
    expect(agentsCiWorkflow).not.toContain("- '.github/workflows/")
    expect(symphonyCiWorkflow).not.toContain("- '.github/workflows/")
    expect(torghutCiWorkflow.match(/- '\.github\/workflows\/[^']+'/g)).toEqual(["- '.github/workflows/torghut-ci.yml'"])
    expect(agentsCiWorkflow).toContain("- 'packages/scripts/src/shared/nix-oci-deploy.ts'")
    expect(symphonyCiWorkflow).not.toContain("- 'packages/scripts/src/shared/nix-oci-deploy.ts'")
    expect(torghutCiWorkflow).not.toContain("- 'packages/scripts/src/shared/nix-oci-deploy.ts'")
    expect(agentsCiWorkflow).not.toContain("- 'package.json'")
    expect(torghutCiWorkflow).not.toContain('oci-digest')
  })

  it('passes only the existing tailnet credentials to Agents CI', () => {
    const router = Bun.YAML.parse(readRepoFile('.github/workflows/pull-request.yml')) as {
      jobs: { agents: { secrets: Record<string, string> } }
    }
    const agents = Bun.YAML.parse(agentsCiWorkflow) as {
      on: { workflow_call: { secrets: Record<string, { required: boolean }> } }
    }
    expect(router.jobs.agents.secrets).toEqual({
      TS_OAUTH_CLIENT_ID: '${{ secrets.TS_OAUTH_CLIENT_ID }}',
      TS_OAUTH_SECRET: '${{ secrets.TS_OAUTH_SECRET }}',
    })
    expect(agents.on.workflow_call.secrets).toEqual({
      TS_OAUTH_CLIENT_ID: { required: false },
      TS_OAUTH_SECRET: { required: false },
    })
  })

  it('runs Symphony deployment convergence regressions in service CI', () => {
    expect(symphonyCiWorkflow).toContain('packages/scripts/src/symphony/verify-deployment.test.ts')
  })

  it('does not fan out migrated image builds on unrelated flake attr changes', () => {
    for (const workflow of [
      atticWorkflow,
      oiratWorkflow,
      bumbaWorkflow,
      froussardWorkflow,
      agentsBuildWorkflow,
      jangarBuildWorkflow,
      symphonyBuildWorkflow,
      sagBuildWorkflow,
    ]) {
      expect(workflow).not.toContain("- 'flake.nix'")
      expect(workflow).not.toContain('- flake.nix')
    }

    expect(symphonyReleaseMetadataScript).not.toContain('flake\\.nix$')
    expect(symphonyReleaseMetadataScript).toContain('nix\\/images\\/openai-codex-cli\\.nix$')
    for (const workflow of [
      oiratWorkflow,
      bumbaWorkflow,
      froussardWorkflow,
      agentsBuildWorkflow,
      jangarBuildWorkflow,
      sagBuildWorkflow,
    ]) {
      expect(workflow).not.toContain("- 'flake.lock'")
      if (![oiratWorkflow, bumbaWorkflow, froussardWorkflow].includes(workflow)) {
        expect(workflow).not.toContain("- 'nix/images/bun-workspace-service.nix'")
      }
    }
    expect(atticWorkflow).not.toContain("- 'flake.lock'")
    expect(atticWorkflow).toContain("- 'nix/images/attic.nix'")
    expect(productNixWorkflow).toContain("- 'flake.nix'")
    expect(productNixWorkflow).toContain("- 'flake.lock'")
    expect(productNixWorkflow).toContain("- 'nix/images/bun-workspace-service.nix'")
    expect(headlampWorkflow).not.toContain("- 'flake.nix'")
  })

  it('gates Bun image publication on the dependency closure', () => {
    for (const workflow of [oiratWorkflow, bumbaWorkflow, froussardWorkflow, signalPublisherBuildWorkflow]) {
      const { on } = Bun.YAML.parse(workflow) as { on: Record<string, { paths: string[] }> }
      const dependencyInputs = [
        'bun.lock',
        'nix/images/bun-workspace-service.nix',
        'nix/images/bun-workspace-deps-source.nix',
        'nix/images/bun-workspace-deps-source.test.sh',
      ]
      expect(on.push.paths).toEqual(expect.arrayContaining(dependencyInputs))
      expect(on.push.paths).not.toContain('nix/check-bun-dependency-closure.sh')
      if (workflow === signalPublisherBuildWorkflow) {
        expect(on.pull_request.paths).toEqual(
          expect.arrayContaining([...dependencyInputs, '.github/workflows/nix-bun-dependency-closure.yml']),
        )
        expect(on.pull_request.paths).not.toContain('nix/check-bun-dependency-closure.sh')
      }
      expect(workflow).toContain('uses: ./.github/workflows/nix-bun-dependency-closure.yml')
      expect(workflow).toMatch(/needs: (dependency-closure|\[dependency-closure, test\])/)
    }
  })

  it('allows Nix dockerTools archives without Docker repo tags', () => {
    expect(inspectOciArchiveScript).toContain('tags:(.RepoTags // [])')
    expect(inspectOciArchiveScript).toContain('(.Architecture | type == "string" and length > 0)')
    expect(inspectOciArchiveScript).toContain('(.Os | type == "string" and length > 0)')
    expect(inspectOciArchiveScript).not.toContain('(.RepoTags | length >= 1)')
  })

  it('gives Skopeo an explicit containers policy on ARC runners', () => {
    expect(ociPushScript).toContain('policy_json="$(mktemp)"')
    expect(ociPushScript).toContain('"type": "insecureAcceptAnything"')
    expect(ociPushScript).toContain('skopeo --policy "${policy_json}" copy')
  })

  it('only lets the manual mirror write non-reserved tags', () => {
    expect(manualDockerWorkflow).toContain('if [[ "${TARGET_TAG}" == kargo-sha-* ]]')
    expect(manualDockerWorkflow).toContain('exit 2')
  })

  it('serializes layer uploads against the shaped registry writer', () => {
    expect(ociPushScript).toContain('--image-parallel-copies 1 --format oci')
  })

  it('precomputes destination digests to avoid redundant registry writes', () => {
    expect(ociPushScript).toContain('copy --dest-precompute-digests')
  })

  it('tags platform latest refs without re-copying image layers', () => {
    expect(ociPushScript).toContain('crane tag "${reference}" "${latest_tag}"')
    expect(ociPushScript).not.toContain(
      'skopeo --policy "${policy_json}" copy --dest-precompute-digests --image-parallel-copies 1 --format oci "docker://${reference}"',
    )
  })

  it('does not use Docker Buildx or docker daemon commands in migrated workflows', () => {
    const migratedWorkflows = [
      atticWorkflow,
      nixOciWorkflow,
      arcRunnerBuildWorkflow,
      oiratWorkflow,
      bumbaWorkflow,
      froussardWorkflow,
      productNixWorkflow,
      agentsBuildWorkflow,
      jangarBuildWorkflow,
      symphonyBuildWorkflow,
      sagBuildWorkflow,
      sagPostDeployVerifyWorkflow,
      torghutBuildWorkflow,
      torghutTaBuildWorkflow,
      torghutWsBuildWorkflow,
      torghutHyperliquidFeedBuildWorkflow,
      torghutCiWorkflow,
    ]
    for (const workflow of migratedWorkflows) {
      expect(workflow).not.toContain('docker/build-push-action')
      expect(workflow).not.toContain('docker load')
      expect(workflow).not.toContain('docker run')
      expect(workflow).not.toContain('docker tag')
      expect(workflow).not.toContain('docker push')
      expect(workflow).not.toContain('docker/setup-buildx-action')
    }
  })

  it('removes synthetic Nix cache and Docker-backed native workflow files', () => {
    expect(repoFileExists('.github/workflows/nix-cache-smoke.yml')).toBe(false)
    expect(repoFileExists('.github/workflows/nix-cache-warm.yml')).toBe(false)
    expect(repoFileExists('.github/workflows/nix-toolchain.yml')).toBe(false)
    expect(repoFileExists('.github/workflows/oci-native-build-common.yml')).toBe(false)
    expect(repoFileExists('.github/workflows/oci-builder-benchmark.yml')).toBe(false)
    expect(repoFileExists('.github/workflows/docker-build-push.yaml')).toBe(false)
    expect(repoFileExists('nix/cache-smoke-input.txt')).toBe(false)
    expect(flake).not.toContain('cacheSmoke')
    expect(flake).not.toContain('cache-smoke')
  })

  it('routes enabled simple app image builds through real Nix OCI attrs', () => {
    expect(flake).toContain('"arc-runner-image"')
    expect(flake).toContain('"oirat-image"')
    expect(flake).toContain('"bumba-image"')
    expect(flake).toContain('"froussard-image"')
    expect(flake).toContain('"headlamp-image"')
    expect(repoFileExists('nix/images/oirat.nix')).toBe(true)
    expect(repoFileExists('nix/images/bumba.nix')).toBe(true)
    expect(repoFileExists('nix/images/froussard.nix')).toBe(true)
    expect(repoFileExists('nix/images/headlamp.nix')).toBe(true)

    for (const [workflow, imageName, packageAttr] of [
      [oiratWorkflow, 'oirat', 'oirat-image'],
      [bumbaWorkflow, 'bumba', 'bumba-image'],
      [froussardWorkflow, 'froussard', 'froussard-image'],
      [headlampWorkflow, 'headlamp', 'headlamp-image'],
    ] as const) {
      expect(workflow).toContain('uses: ./.github/workflows/nix-oci-build-common.yml')
      expect(workflow).toContain(`image_name: ${imageName}`)
      expect(workflow).toContain(`package_attr: ${packageAttr}`)
      expect(workflow).toContain('publish_kargo_tag: true')
      expect(workflow).not.toContain('release_artifact_name:')
      expect(workflow).toContain('tag: sha-${{ github.sha }}')
      expect(workflow).not.toContain('uses: ./.github/workflows/docker-build-common.yaml')
    }
  })

  it('publishes immutable Kargo aliases only for enrolled image builds', () => {
    expect(nixOciWorkflow).toContain("github.event_name == 'push' && github.ref == 'refs/heads/main'")
    expect(nixOciWorkflow).toContain("github.event_name == 'workflow_dispatch'")
    expect(nixOciWorkflow).toContain("github.ref == 'refs/heads/main' || inputs.publish_on_dispatch")
    expect(nixOciWorkflow).toContain('name: Push platform image without Docker')
    expect(nixOciWorkflow).toContain('name: Warm Nix build outputs in Attic')
    expect(nixOciWorkflow).toContain('publish-index:')
    for (const workflow of [
      oiratWorkflow,
      bumbaWorkflow,
      froussardWorkflow,
      symphonyBuildWorkflow,
      jangarBuildWorkflow,
      torghutBuildWorkflow,
      torghutTaBuildWorkflow,
      torghutWsBuildWorkflow,
      torghutHyperliquidFeedBuildWorkflow,
      headlampWorkflow,
      atticWorkflow,
    ]) {
      expect(workflow).toContain('publish_kargo_tag: true')
      expect(workflow).not.toContain('release_artifact_name:')
    }
    expect(agentsBuildWorkflow).toContain('publish_kargo_tag: false')
    expect(agentsBuildWorkflow).toContain('publish-kargo-tag')
    expect(nixOciWorkflow).toContain('default: false')
    expect(nixOciWorkflow).toContain('PUBLISH_KARGO_TAG}')
    expect(nixOciWorkflow).toContain('GITHUB_REF}" = "refs/heads/main"')
    expect(nixOciWorkflow).toContain('kargo-sha-${SOURCE_SHA}')
    expect(sagBuildWorkflow).toContain('publish_kargo_tag: false')
    expect(sagBuildWorkflow).not.toContain('release_artifact_name:')
  })

  it('routes the enabled Headlamp image through a real Nix OCI attr', () => {
    expect(flake).toContain('"headlamp-image"')
    expect(repoFileExists('nix/images/headlamp.nix')).toBe(true)
    expect(headlampImageModule).toContain('pkgs.fetchFromGitHub')
    expect(headlampImageModule).toContain('rev = headlampSha')
    expect(headlampImageModule).toContain('goVersion = "1.26.8"')
    expect(headlampImageModule).toContain('https://go.dev/dl/go${goVersion}.linux-${goPlatform.arch}.tar.gz')
    expect(headlampImageModule).toContain('pkgs.buildGoModule.override { go = headlampGo; }')
    expect(headlampImageModule).toContain('headlampBuildGoModule')
    expect(headlampImageModule).toContain('buildNpmPackage')
    expect(headlampImageModule).toContain('pkgs.dockerTools.buildLayeredImage')
    expect(headlampImageModule).toContain('REACT_APP_ENABLE_WEBSOCKET_MULTIPLEXER')
    expect(headlampImageModule).toContain('"HEADLAMP_STATIC_PLUGINS_DIR=/headlamp/static-plugins"')
    expect(headlampImageModule).toContain('"HOME=/tmp"')
    expect(headlampImageModule).toContain('etc/ssl/certs/ca-certificates.crt')
    expect(headlampImageModule).toContain('export HOME="$TMPDIR/home"')
    expect(headlampImageModule).toContain('0004-static-copy-writable.patch')
    expect(headlampStaticCopyPatch).toContain('func makeStaticIndexWritable(staticDir string) error')
    expect(headlampStaticCopyPatch).toContain('os.Remove(indexPath)')
    expect(headlampStaticCopyPatch).toContain('os.WriteFile(indexPath, data, fs.FileMode(0o600))')
    expect(headlampStaticCopyPatch).not.toContain('filepath.WalkDir')
    expect(headlampStaticCopyPatch).not.toContain('os.Chmod')
    expect(headlampImageModule).toContain('cp main.js package.json "$out/static-plugins/prometheus/"')
    expect(headlampImageModule).not.toContain('chmod -R u+w "$out/headlamp/frontend"')
    expect(headlampImageModule).not.toContain('find "$out/headlamp/frontend" -type d -exec chmod 0777 {} +')
    expect(headlampImageModule).not.toContain('find "$out/headlamp/frontend" -type f -exec chmod 0666 {} +')
    expect(headlampImageModule).not.toContain('cp prometheus/main.js prometheus/package.json')
    expect(headlampImageModule).not.toContain('created = "now"')
    expect(headlampImageModule).not.toContain('docker build')
    expect(headlampValues).toContain('name: headlamp-tmp')
    expect(headlampValues).toContain('mountPath: /tmp')
    expect(headlampValues).toContain('emptyDir: {}')

    expect(headlampWorkflow).toContain('uses: ./.github/workflows/nix-oci-build-common.yml')
    expect(headlampWorkflow).toContain('image_name: headlamp')
    expect(headlampWorkflow).toContain('package_attr: headlamp-image')
    expect(headlampWorkflow).toContain('publish_kargo_tag: true')
    expect(headlampWorkflow).not.toContain('release_artifact_name:')
    expect(headlampWorkflow).toContain('tag: sha-${{ github.sha }}')
    expect(headlampWorkflow).toContain('sh services/headlamp/scripts/test-upstream.sh')
    expect(headlampWorkflow).not.toContain('docker/build-push-action')
    expect(headlampWorkflow).not.toContain('docker/setup-buildx-action')
    expect(headlampWorkflow).not.toContain('docker buildx')
    expect(headlampWorkflow).not.toContain('docker run')
    expect(headlampWorkflow).not.toContain('docker push')
  })

  it('routes the enabled Symphony fleet image through a real Nix OCI attr', () => {
    expect(flake).toContain('"symphony-image"')
    expect(repoFileExists('nix/images/symphony.nix')).toBe(true)
    expect(symphonyImageModule).toContain('import ./openai-codex-cli.nix')
    expect(openaiCodexCliModule).toContain('pname = "openai-codex-cli"')
    expect(openaiCodexCliModule).toContain('version = codexVersion')
    expect(symphonyImageModule).toContain('dependencyClosure = "bunCache";')
    expect(symphonyImageModule).toContain('"@proompteng/symphony"')
    expect(symphonyImageModule).toContain('pkgs.uv')

    expect(symphonyBuildWorkflow).toContain('uses: ./.github/workflows/nix-oci-build-common.yml')
    expect(symphonyBuildWorkflow).toContain('image_name: symphony')
    expect(symphonyBuildWorkflow).toContain('package_attr: symphony-image')
    expect(symphonyBuildWorkflow).toContain("- 'nix/images/openai-codex-cli.nix'")
    expect(symphonyBuildWorkflow).toContain('publish_kargo_tag: true')
    expect(symphonyBuildWorkflow).not.toContain('release_artifact_name:')
    expect(symphonyBuildWorkflow).toContain('tag: sha-${{ github.sha }}')
    expect(symphonyBuildWorkflow).not.toContain("- '.github/workflows/symphony-post-deploy-verify.yml'")
    expect(symphonyBuildWorkflow).not.toContain('oven-sh/setup-bun')
    expect(symphonyBuildWorkflow).not.toContain('docker/setup-buildx-action')
  })

  it('keeps Symphony post-deploy verification observe-only on the Kargo branch', () => {
    const pushTrigger = symphonyPostDeployVerifyWorkflow.slice(
      symphonyPostDeployVerifyWorkflow.indexOf('  push:'),
      symphonyPostDeployVerifyWorkflow.indexOf('  workflow_dispatch:'),
    )

    expect(symphonyPostDeployVerifyWorkflow).toContain('name: symphony-post-deploy-verify')
    expect(pushTrigger).toContain('- kargo/symphony')
    expect(pushTrigger).not.toContain('- main')
    expect(pushTrigger).toContain("- 'argocd/applications/symphony/**'")
    expect(pushTrigger).toContain("- 'argocd/applications/symphony-jangar/**'")
    expect(pushTrigger).not.toContain('symphony-torghut')
    expect(symphonyPostDeployVerifyWorkflow).toContain('contents: read')
    expect(symphonyPostDeployVerifyWorkflow).toContain('Verify Symphony fleet deployment health and digest')
    expect(symphonyPostDeployVerifyWorkflow).toContain('--expected-revision "${GITHUB_SHA}"')
    expect(symphonyPostDeployVerifyWorkflow).not.toContain('contents: write')
    expect(symphonyPostDeployVerifyWorkflow).not.toContain('pull-requests: write')
    expect(symphonyPostDeployVerifyWorkflow).not.toContain('Prepare rollback manifests')
    expect(symphonyPostDeployVerifyWorkflow).not.toContain('create-pull-request')
  })

  it('routes the enabled Sag image through a real Nix OCI attr', () => {
    expect(flake).toContain('"sag-image"')
    expect(repoFileExists('nix/images/sag.nix')).toBe(true)
    expect(sagImageModule).toContain('dependencyClosure = "bunCache";')
    expect(sagImageModule).toContain('"@proompteng/codex"')
    expect(sagImageModule).toContain('"@proompteng/sag"')
    expect(sagImageModule).toContain('import ./openai-codex-cli.nix')

    expect(sagBuildWorkflow).toContain('uses: ./.github/workflows/nix-oci-build-common.yml')
    expect(sagBuildWorkflow).toContain('image_name: sag')
    expect(sagBuildWorkflow).toContain('package_attr: sag-image')
    expect(sagBuildWorkflow).toContain("- 'nix/images/openai-codex-cli.nix'")
    expect(sagBuildWorkflow).toContain('publish_kargo_tag: false')
    expect(sagBuildWorkflow).not.toContain('release_artifact_name:')
    expect(sagBuildWorkflow).toContain('tag: sha-${{ github.sha }}')
    expect(sagBuildWorkflow).not.toContain('oven-sh/setup-bun')
    expect(sagBuildWorkflow).not.toContain('docker/setup-buildx-action')

    expect(sagPostDeployVerifyWorkflow).toContain('Determine Sag ApplicationSet state')
    expect(sagPostDeployVerifyWorkflow).toContain('argocd/applicationsets/product.yaml')
    expect(sagPostDeployVerifyWorkflow).toContain("if: steps.sag.outputs.enabled == 'true'")
    expect(sagPostDeployVerifyWorkflow).toContain(
      'Sag is disabled in the product ApplicationSet; post-deploy verification is not applicable.',
    )
    expect(sagPostDeployVerifyWorkflow).toContain('kubectl -n sag rollout status deployment/sag')
    expect(sagPostDeployVerifyWorkflow).toContain('desired_replicas=')
    expect(sagPostDeployVerifyWorkflow).toContain(
      'Sag desired replicas is 0; runtime rollout smoke is intentionally skipped',
    )
    expect(sagPostDeployVerifyWorkflow).toContain('Sag deployment image does not contain expected digest')
    expect(sagPostDeployVerifyWorkflow).toContain('get application sag -o json 2>')
    expect(sagPostDeployVerifyWorkflow).toContain('Sag Argo application is not readable yet; retrying.')
    expect(sagPostDeployVerifyWorkflow).toContain('jq -e . >/dev/null 2>&1')
  })

  it('routes the enabled Jangar image through a real Nix OCI attr', () => {
    expect(flake).toContain('"jangar-image"')
    expect(repoFileExists('nix/images/jangar.nix')).toBe(true)
    expect(jangarImageModule).toContain('dependencyClosure = "bunCache";')
    expect(jangarImageModule).toContain('"@proompteng/jangar"')
    expect(jangarImageModule).toContain('"@proompteng/cx-tools"')
    expect(jangarImageModule).toContain('"@proompteng/temporal-bun-sdk"')
    expect(jangarImageModule).toContain('"packages/temporal-bun-sdk"')
    expect(jangarImageModule).toContain('"bun --cwd=packages/temporal-bun-sdk run build"')
    expect(jangarImageModule).toContain(
      'for package in agent-contracts codex cx-tools design discord otel temporal-bun-sdk',
    )
    expect(jangarImageModule).toContain('cp -R "$TMPDIR/work/services/jangar/node_modules"')
    expect(jangarImageModule).toContain('services/bumba/scripts/verify-temporal-runtime.ts')
    expect(jangarImageModule).not.toContain('ln -s /app/node_modules "$out/app/services/bumba/node_modules"')
    expect(jangarImageModule).toContain('node-gyp rebuild')
    expect(jangarImageModule).toContain('test -f build/Release/pty.node')
    expect(jangarImageModule).toContain('rm -rf build')
    expect(jangarImageModule).toContain('node-pty native module missing from runtime node_modules')
    expect(jangarImageModule).toContain(
      'cp -R "$node_pty_dir/build" "$out/app/services/jangar/.output/server/node_modules/node-pty/build"',
    )
    expect(jangarImageModule).toContain('import ./openai-codex-cli.nix')
    expect(jangarImageModule).toContain('openvscode-server')
    expect(jangarImageModule).toContain('import ./bun-workspace-service.nix')
    expect(jangarImageModule).not.toContain('created = "now"')
    expect(jangarImageModule).not.toContain('docker build')

    expect(jangarBuildWorkflow).toContain('uses: ./.github/workflows/nix-oci-build-common.yml')
    expect(jangarBuildWorkflow).toContain('image_name: jangar')
    expect(jangarBuildWorkflow).toContain('package_attr: jangar-image')
    expect(jangarBuildWorkflow).toContain("- 'nix/images/openai-codex-cli.nix'")
    expect(jangarBuildWorkflow).toContain('publish_kargo_tag: true')
    expect(jangarBuildWorkflow).toContain('kargo_tag_include_run_id: true')
    expect(jangarBuildWorkflow).not.toContain('release_artifact_name:')
    expect(jangarBuildWorkflow).toContain('tag: sha-${{ github.sha }}')
    expect(jangarBuildWorkflow).not.toContain("- '.github/workflows/jangar-post-deploy-verify.yml'")
    expect(jangarBuildWorkflow).not.toContain('oven-sh/setup-bun')
    expect(jangarBuildWorkflow).not.toContain('docker/setup-buildx-action')
  })

  it('keeps Jangar post-deploy verification observe-only without rollback PR automation', () => {
    const pushTrigger = jangarPostDeployVerifyWorkflow.slice(
      jangarPostDeployVerifyWorkflow.indexOf('  push:'),
      jangarPostDeployVerifyWorkflow.indexOf('  workflow_dispatch:'),
    )

    expect(jangarPostDeployVerifyWorkflow).toContain('name: jangar-post-deploy-verify')
    expect(pushTrigger).toContain('- kargo/jangar')
    expect(pushTrigger).not.toContain('- main')
    expect(pushTrigger).toContain("- 'argocd/applications/jangar/**'")
    expect(jangarPostDeployVerifyWorkflow).toContain('contents: read')
    expect(jangarPostDeployVerifyWorkflow).toContain('Verify deployment health and digest')
    expect(jangarPostDeployVerifyWorkflow).toContain('Sync Temporal routing after rollout')
    expect(jangarPostDeployVerifyWorkflow).toContain('--allow-no-versioned-pollers')
    expect(jangarPostDeployVerifyWorkflow).toContain('bun install --frozen-lockfile --ignore-scripts')
    expect(jangarPostDeployVerifyWorkflow).toContain('--filter @proompteng/scripts')
    expect(jangarPostDeployVerifyWorkflow).toContain('--filter @proompteng/temporal-bun-sdk')
    expect(jangarPostDeployVerifyWorkflow).toContain('bun run --filter @proompteng/temporal-bun-sdk build')
    expect(jangarPostDeployVerifyWorkflow.indexOf('Install Temporal routing dependencies')).toBeLessThan(
      jangarPostDeployVerifyWorkflow.indexOf('Sync Temporal routing after rollout'),
    )
    expect(jangarPostDeployVerifyWorkflow).not.toContain('contents: write')
    expect(jangarPostDeployVerifyWorkflow).not.toContain('pull-requests: write')
    expect(jangarPostDeployVerifyWorkflow).not.toContain('Prepare rollback manifests')
    expect(jangarPostDeployVerifyWorkflow).not.toContain('Open rollback pull request')
    expect(jangarPostDeployVerifyWorkflow).not.toContain('peter-evans/create-pull-request')
    expect(jangarPostDeployVerifyWorkflow).not.toContain('codex/jangar-rollback')
    expect(jangarPostDeployVerifyWorkflow).not.toContain('rollback(jangar)')
  })

  it('routes the enabled Torghut family images through real Nix OCI attrs', () => {
    for (const [workflow, imageName, packageAttr] of [
      [torghutBuildWorkflow, 'torghut', 'torghut-image'],
      [torghutTaBuildWorkflow, 'torghut-ta', 'torghut-ta-image'],
      [torghutWsBuildWorkflow, 'torghut-ws', 'torghut-ws-image'],
      [torghutHyperliquidFeedBuildWorkflow, 'torghut-hyperliquid-feed', 'torghut-hyperliquid-feed-image'],
    ] as const) {
      expect(workflow).toContain('uses: ./.github/workflows/nix-oci-build-common.yml')
      expect(workflow).toContain(`image_name: ${imageName}`)
      expect(workflow).toContain(`package_attr: ${packageAttr}`)
      expect(workflow).toContain('publish_kargo_tag: true')
      expect(workflow).not.toContain('release_artifact_name:')
      expect(workflow).toContain('tag: sha-${{ github.sha }}')
    }

    for (const packageAttr of [
      'torghut-image',
      'torghut-ta-image',
      'torghut-ws-image',
      'torghut-hyperliquid-feed-image',
    ]) {
      expect(flake).toContain(`"${packageAttr}"`)
    }
    const torghutRuntimeContents = expectNixListBlock(torghutImageModule, 'contents')
    const torghutRuntimePath = expectNixMakeBinPathBlock(torghutImageModule, 'runtimePath')
    expect(torghutImageModule).toContain('pkgs.uv')
    expect(torghutRuntimeContents).toContain('pkgs.bash')
    expect(torghutRuntimePath).toContain('pkgs.bash')
    expect(torghutImageModule).toContain('pkgs.stdenv.cc.cc.lib')
    expect(torghutImageModule).toContain('"LD_LIBRARY_PATH=${runtimeLibraryPath}"')
    expect(torghutImageModule).toContain('"PYTHONPATH=/app"')
    expect(torghutTaImageModule).toContain('pkgs.dockerTools.pullImage')
    expect(torghutTaImageModule).toContain('sha256:dbbc4a0745fbcbf87a3d0d772f50127920e3220779ce2b9ae0179e6ee7a44cca')
    expect(torghutTaImageModule).toContain('sha256:ff1d667c4c13912fe89c3a5365e72c6faabe44d1a9cc9f41025989833b1c4d2c')
    expect(torghutTaImageModule).toContain('flink-s3-fs-hadoop-2.2.1.jar')
    expect(torghutTaImageModule).not.toContain('flink-2.2.1-bin-scala_2.12.tgz')
    expect(torghutTaImageModule).not.toContain('archive.apache.org/dist/flink')
    expect(torghutWsImageModule).toContain('ForwarderAppKt')
    expect(torghutHyperliquidFeedImageModule).toContain('HyperliquidFeedAppKt')
  })

  it('routes the enabled Agents service images through real Nix OCI attrs', () => {
    for (const [job, imageName] of [
      ['controller-image', 'agents-controller'],
      ['control-plane-image', 'agents-control-plane'],
      ['agents-shell-image', 'agents-shell'],
      ['runner-image', 'agents-codex-runner'],
    ] as const) {
      const packageAttr = `${imageName}-image`
      expect(agentsImageModule).toContain(`"${packageAttr}"`)
      expect(agentsBuildJobs[job]).toMatchObject({
        with: {
          image_name: imageName,
          package_attr: packageAttr,
          tag: 'prepare-sha-${{ github.sha }}-run-${{ github.run_id }}',
          publish_index: false,
          publish_kargo_tag: false,
        },
      })
    }
    expect(agentsBuildWorkflow).not.toContain('kargo_tag_include_run_id: true')
    expect(agentsBuildWorkflow).not.toContain('release_artifact_name:')

    const uploadValuesIndex = agentsBuildWorkflow.indexOf('name: Upload rendered Agents values')
    const publishReceiptsIndex = agentsBuildWorkflow.indexOf('name: Publish complete Agents receipt set for Kargo')
    expect(uploadValuesIndex).toBeGreaterThan(-1)
    expect(publishReceiptsIndex).toBeGreaterThan(uploadValuesIndex)
    expect(agentsBuildWorkflow.match(/--defer-kargo-tag/g)).toHaveLength(2)
    expect(agentsBuildWorkflow).toContain('bun run packages/scripts/src/shared/oci.ts publish-kargo-tag')
    expect(agentsBuildWorkflow).toContain('KARGO_TAG: kargo-sha-${{ github.sha }}-run-${{ github.run_id }}')
    expect(agentsBuildWorkflow).not.toContain('outputs.platform_digest_')
    expect(agentsBuildWorkflow).toContain('CONTROLLER_DIGEST: ${{ steps.receipts.outputs.controller_digest }}')
    expect(agentsBuildWorkflow).toContain('CONTROL_PLANE_DIGEST: ${{ steps.receipts.outputs.control_plane_digest }}')
    expect(agentsBuildWorkflow).toContain('AGENTS_SHELL_DIGEST: ${{ steps.receipts.outputs.agents_shell_digest }}')
    expect(agentsBuildWorkflow).toContain('RUNNER_DIGEST: ${{ steps.receipts.outputs.runner_digest }}')
    expect(agentsBuildWorkflow).toContain("'services/anypi/**'")
    expect(agentsBuildWorkflow).toContain('IMAGE: registry.ide-newton.ts.net/lab/anypi')
    expect(agentsBuildWorkflow).toContain('ANYPI_IMAGE: registry.ide-newton.ts.net/lab/anypi')
    expect(agentsBuildWorkflow).toContain('ANYPI_REFERENCE: ${{ steps.anypi-receipt.outputs.reference }}')
    expect(agentsBuildJobs['anypi-image']).toMatchObject({
      'runs-on':
        "${{ (github.event_name != 'workflow_dispatch' || inputs.tmpfs) && format('{0}-tmpfs', matrix.runner) || matrix.runner }}",
      strategy: {
        matrix: {
          include: [
            { platform: 'linux/amd64', arch: 'amd64', runner: 'arc-amd64' },
            { platform: 'linux/arm64', arch: 'arm64', runner: 'arc-arm64' },
          ],
        },
      },
    })
    expect(agentsBuildJobs['publish-kargo-receipts']).toMatchObject({
      needs: ['write-values', 'anypi-image'],
    })

    expect(flake).toContain('import ./nix/images/agents.nix')
    expect(agentsImageModule).toContain('import ./openai-codex-cli.nix')
    expect(agentsImageModule).toContain('"agents-codex-runner-image"')
    expect(agentsImageModule).toContain('pname = "alpaca-mcp-server";')
    expect(agentsImageModule).toContain('version = "2.0.1";')
    expect(agentsImageModule).toContain('pname = "fastmcp";')
    expect(agentsImageModule).toContain('version = "2.13.2";')
    expect(agentsImageModule).toContain('pname = "mcp";')
    expect(agentsImageModule).toContain('version = "1.19.0";')
    expect(agentsImageModule).toContain('pname = "beartype";')
    expect(agentsImageModule).toContain('version = "0.22.2";')
    expect(agentsImageModule).toContain('pname = "alpaca-py";')
    expect(agentsImageModule).toContain('pname = "pandas-ta-classic";')
    expect(agentsImageModule).toContain('pythonPackages.buildPythonPackage')
    expect(agentsBuildWorkflow).toContain('uses: ./.github/workflows/nix-oci-build-common.yml')
    expect(agentsBuildWorkflow).toContain('tag: sha-${{ github.sha }}')
    expect(agentsBuildWorkflow).not.toContain('Resolve preserved runner image pin')
    expect(agentsBuildWorkflow).toContain('--runner-tag "${TAG}"')
    expect(agentsBuildWorkflow).toContain('--runner-repository registry.ide-newton.ts.net/lab/agents-codex-runner')
    expect(agentsBuildWorkflow).toContain("'charts/agents/crds/**'")
    expect(agentsBuildWorkflow).toContain("'charts/agents/**'")
    expect(agentsBuildWorkflow).toContain("'argocd/applications/agents/**'")
    expect(agentsBuildWorkflow).toContain("'packages/scripts/src/agents/update-values.ts'")
    expect(agentsBuildWorkflow).not.toContain("'packages/scripts/src/agents/**'")
    for (const runtimePackage of ['agent-contracts', 'codex', 'cx-tools', 'otel', 'temporal-bun-sdk']) {
      expect(agentsBuildWorkflow).toContain(`'packages/${runtimePackage}/**'`)
    }
    expect(agentsBuildWorkflow).toContain("'!**/*.test.ts'")
    expect(agentsBuildWorkflow).toContain("'!**/*.spec.ts'")
    expect(agentsBuildWorkflow).toContain("'!**/*.md'")
    expect(agentsBuildWorkflow).not.toContain('oven-sh/setup-bun')
    expect(agentsBuildWorkflow).not.toContain('docker/setup-buildx-action')
    expect(agentsBuildWorkflow).not.toContain('docker buildx')

    expect(agentsImageModule).toContain('dependencyClosure = "bunCache";')
    expect(agentsImageModule).toContain('agentsRuntimeRoot = import ./bun-workspace-service.nix')
    expect(agentsImageModule).toContain('returnRuntimeRoot = true;')
    expect(agentsImageModule).toContain('runtimeRoot = agentsRuntimeRoot;')
    expect(agentsImageModule).toContain('runtimeSourceFilter = rel: _type:')
    expect(agentsImageModule).toContain('sourcePaths = runnerSourcePaths;')
    expect(agentsImageModule).toContain('buildCommands = runnerBuildCommands;')
    expect(agentsImageModule).toContain('lib.hasSuffix ".test.ts" rel')
    expect(agentsImageModule).toContain('lib.hasSuffix ".md" rel')
    expect(agentsImageModule).toContain('"@proompteng/agents"')
    expect(agentsImageModule).toContain('"@proompteng/cx-tools"')
    expect(agentsImageModule).toContain('"charts/agents/crds"')
    expect(agentsImageModule).toContain('"agents-controller-image"')
    expect(agentsImageModule).toContain('"agents-control-plane-image"')
    expect(agentsImageModule).toContain('"agents-shell-image"')
    expect(agentsImageModule).toContain('"agents-codex-runner-image"')
    expect(agentsImageModule).toContain('"$out/workspace"')
    expect(agentsImageModule).toContain('#!${pkgs.bash}/bin/bash')
    expect(agentsImageModule).not.toContain('#!/usr/bin/env bash')
  })

  it.each(['', 'agents-shell', 'tampered-provenance'])(
    'binds Agents Nix receipts strictly to builder-emitted immutable digests (case %j)',
    (scenario) => {
      const prepare = agentsBuildJobs['write-values'].steps?.find((step) => step.id === 'receipts')?.run
      if (!prepare) throw new Error('Missing Agents index preparation script')
      const directory = mkdtempSync(join(tmpdir(), 'agents-receipt-preparation-'))
      try {
        const sha = 'a'.repeat(40)
        const runId = '1234'
        const createdAt = '2026-11-29T06:00:00Z'
        const indexDigest = `sha256:${'b'.repeat(64)}`
        const logsRoot = join(directory, 'logs')
        const output = join(directory, 'github-output')
        const memberDefs = [
          ['controller', 'agents-controller', '1', '2'],
          ['control_plane', 'agents-control-plane', '3', '4'],
          ['agents_shell', 'agents-shell', '5', '6'],
          ['runner', 'agents-codex-runner', '7', '8'],
        ] as const
        for (const [, member, amdHex, armHex] of memberDefs) {
          const image = `registry.ide-newton.ts.net/lab/${member}`
          for (const [arch, hex] of [
            ['amd64', amdHex],
            ['arm64', armHex],
          ] as const) {
            const logDir = join(logsRoot, `nix-oci-logs-${member}-${arch}`)
            mkdirSync(logDir, { recursive: true })
            writeFileSync(
              join(logDir, `oci-push-${arch}.log`),
              `Pushed ${image}:prepare-sha-${sha}-run-${runId}-${arch}@sha256:${hex.repeat(64)}.\n`,
            )
          }
        }
        const result = Bun.spawnSync(
          [
            'bash',
            '-c',
            `git() {
  [[ "$1 $2 $3" = "show -s --format=%cI" ]] || return 42
  printf '%s\\n' "$CREATED_AT"
}
crane() {
  [[ "$1" = "config" ]] || return 42
  local ref="$2"
  local digest="\${ref#*@}"
  local arch="amd64"
  case "$digest" in
    sha256:2*|sha256:4*|sha256:6*|sha256:8*) arch="arm64" ;;
  esac
  local rev="$GITHUB_SHA"
  if [[ "$SCENARIO" = "tampered-provenance" && "$ref" = *"agents-controller@"* ]]; then
    rev="deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
  fi
  printf '{"os":"linux","architecture":"%s","config":{"Labels":{"org.opencontainers.image.revision":"%s","org.opencontainers.image.created":"%s"}}}\\n' "$arch" "$rev" "$CREATED_AT"
}
bun() {
  [[ "$1 $2 $3 $4" = "run packages/scripts/src/shared/oci.ts create-index --image" ]] || return 42
  local image="$5" member="\${5##*/}"
  printf '%s\\n' "$@" > "$FIXTURE/$member"
  [[ "$member" != "$SCENARIO" ]] || return 42
  printf 'digest=%s\\nreference=%s@%s\\n' "$DIGEST" "$image" "$DIGEST" > "$GITHUB_OUTPUT"
}
${prepare}`,
          ],
          {
            env: {
              ...process.env,
              FIXTURE: directory,
              NIX_OCI_LOGS_ROOT: logsRoot,
              SCENARIO: scenario,
              CREATED_AT: createdAt,
              DIGEST: indexDigest,
              GITHUB_SHA: sha,
              GITHUB_REPOSITORY: 'proompteng/lab',
              GITHUB_RUN_ID: runId,
              GITHUB_OUTPUT: output,
            },
          },
        )
        expect(result.exitCode).toBe(scenario ? 1 : 0)
        if (scenario) {
          expect(existsSync(output)).toBe(false)
          return
        }
        const outputs = []
        for (const [key, member, amdHex, armHex] of memberDefs) {
          const image = `registry.ide-newton.ts.net/lab/${member}`
          expect(readFileSync(join(directory, member), 'utf8').trim().split('\n')).toEqual([
            'run',
            'packages/scripts/src/shared/oci.ts',
            'create-index',
            '--image',
            image,
            '--tag',
            `receipt-kargo-sha-${sha}-run-${runId}`,
            '--arch-tag',
            `linux/amd64=${image}@sha256:${amdHex.repeat(64)}`,
            '--arch-tag',
            `linux/arm64=${image}@sha256:${armHex.repeat(64)}`,
            '--annotation',
            'org.opencontainers.image.source=https://github.com/proompteng/lab',
            '--annotation',
            `org.opencontainers.image.revision=${sha}`,
            '--annotation',
            `ai.proompteng.github-actions-run-id=${runId}`,
            '--annotation',
            'ai.proompteng.github-actions-build-conclusion=success',
            '--kargo-tag',
            `kargo-sha-${sha}-run-${runId}`,
            '--defer-kargo-tag',
          ])
          outputs.push(`${key}_digest=${indexDigest}`, `${key}_reference=${image}@${indexDigest}`)
        }
        expect(readFileSync(output, 'utf8').trim().split('\n')).toEqual(outputs)
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    },
  )

  it('preserves isolated Bun workspace runtime dependencies in Agents images', () => {
    expect(agentsImageModule).toContain('copyWorkspaceNodeModules()')
    expect(agentsImageModule).toContain(
      'copyWorkspaceNodeModules "$TMPDIR/work/packages/$package/node_modules" "$out/app/packages/$package/node_modules"',
    )
    expect(agentsImageModule).toContain(
      'copyWorkspaceNodeModules "$TMPDIR/work/services/agents/node_modules" "$out/app/services/agents/node_modules"',
    )
    expect(agentsImageModule).toContain('rm -rf "$target_path"')
    expect(agentsImageModule).toContain('cp -R "$source_path/." "$target_path/"')
    expect(agentsImageModule).toContain('linkBunIsolatedPackage "effect"')
    expect(agentsImageModule).toContain('realpath --relative-to="$(dirname "$target_path")" "$package_path"')
    expect(agentsImageModule).toContain('Bun isolated package not found in runtime image')
  })

  it('routes enabled product app image builds through real Nix OCI attrs', () => {
    const product = Bun.YAML.parse(productNixWorkflow) as {
      on: { push: { paths: string[] } }
      jobs: { changes: { steps: { id?: string; with?: { filters: string } }[] } }
    }
    const planner = product.jobs.changes.steps.find((step) => step.id === 'filter')
    if (!planner?.with) throw new Error('Missing product image planner')
    const productInputs = Bun.YAML.parse(planner.with.filters) as Record<string, string[]>
    for (const [service, packageAttr] of [
      ['proompteng', 'proompteng-image'],
      ['app', 'app-image'],
      ['synthesis', 'synthesis-image'],
      ['docs', 'docs-image'],
    ] as const) {
      expect(flake).toContain(`"${packageAttr}"`)
      expect(repoFileExists(`nix/images/${service}.nix`)).toBe(true)
      expect(productNixWorkflow).toContain(`image_name: ${service}`)
      expect(productNixWorkflow).toContain(`package_attr: ${packageAttr}`)
      expect(productNixWorkflow).toContain('publish_kargo_tag: true')
      expect(productNixWorkflow).not.toContain('release_artifact_name:')
      expect(productInputs[service]).toContain('packages/design/**')
    }

    expect(productNixWorkflow).toContain('uses: ./.github/workflows/nix-oci-build-common.yml')
    expect(productNixWorkflow).toContain('tag: sha-${{ github.sha }}')
    expect(product.on.push.paths).toContain('packages/design/**')
    expect(productNixWorkflow.match(/- '\.github\/workflows\/nix-oci-build-common\.yml'/g)).toBeNull()
    expect(flake).toContain('"olden-image"')
    expect(repoFileExists('nix/images/olden.nix')).toBe(true)
    expect(productNixWorkflow).not.toContain('image_name: olden')
    expect(productNixWorkflow).not.toContain('build_olden')
    expect(productNixWorkflow).not.toContain("'apps/olden/**'")
    expect(productNixWorkflow).not.toContain("'nix/images/olden.nix'")
    expect(productNixWorkflow).not.toContain('uses: ./.github/workflows/docker-build-common.yaml')
    expect(productNixWorkflow).not.toContain('mathieudutour/github-tag-action')
    expect(productNixWorkflow).not.toContain('ncipollo/release-action')
    expect(productNixWorkflow).toContain("'argocd/applications/docs/**'")
    expect(productNixWorkflow).toContain("'argocd/applications/app/**'")
    expect(productNixWorkflow).toContain("'argocd/applications/proompteng/**'")
    expect(productNixWorkflow).not.toContain("'argocd/applications/olden/**'")
    expect(productNixWorkflow).toContain("'argocd/applications/synthesis/**'")
    expect(appImageModule).toContain('"@proompteng/source"')
    expect(appImageModule).toContain('dependencyClosure = "bunCacheArchive";')
    expect(bunWorkspaceServiceModule).toContain('nix-store --dump "$BUN_INSTALL_CACHE_DIR" > "$out"')
    expect(bunWorkspaceServiceModule).toContain('nix-store --restore "$BUN_INSTALL_CACHE_DIR" < ${deps}')
    for (const imageModule of productImageModules) {
      expect(imageModule).toContain('dependencyClosure = "bunCache";')
    }
    expect(bunWorkspaceServiceModule).toContain('cp -R ${depsSource}/. "$TMPDIR/work/"')
    expect(bunWorkspaceServiceModule).toContain('--cache-dir "$BUN_INSTALL_CACHE_DIR"')
    expect(bunWorkspaceServiceModule).toContain('for attempt in 1 2 3')
    expect(bunWorkspaceServiceModule).toContain('IntegrityCheckFailed|Integrity check failed')
    expect(bunWorkspaceServiceModule).toContain('rm -rf "$BUN_INSTALL_CACHE_DIR"')
    expect(bunWorkspaceServiceModule).toContain("find . -path '*/node_modules' -prune -exec rm -rf {} +")
  })

  it('rebuilds migrated simple app images for GitOps-only manifest changes', () => {
    expect(oiratWorkflow).toContain("'argocd/applications/oirat/**'")
    expect(bumbaWorkflow).toContain("'argocd/applications/bumba/**'")
    expect(bumbaWorkflow).not.toContain("'argocd/applicationsets/product.yaml'")
    expect(froussardWorkflow).toContain("'argocd/applications/froussard/**'")
    expect(headlampWorkflow).toContain("'argocd/applications/headlamp/**'")
  })

  it('keeps migrated app builds on the shared Nix image helper', () => {
    for (const script of [
      oiratBuildScript,
      bumbaBuildScript,
      atticBuildScript,
      froussardBuildScript,
      headlampBuildScript,
      symphonyBuildScript,
      sagBuildScript,
      jangarBuildScript,
      agentsBuildScript,
      torghutImageBuildersScript,
      ...productBuildScripts,
    ]) {
      expect(script).toContain("from '../shared/nix-oci-deploy'")
      expect(script).not.toContain("from '../shared/docker'")
      expect(script).not.toContain('buildAndPushDockerImage')
      expect(script).not.toContain('inspectImageDigest')
    }
    for (const service of ['jangar', 'symphony']) {
      expect(repoFileExists(`packages/scripts/src/${service}/update-manifests.ts`)).toBe(false)
    }
    for (const command of [
      'deploy-service',
      'deploy-ta',
      'deploy-agentruns',
      'source-ci',
      'update-manifests',
      'update-ta-manifest',
      'update-ws-manifest',
      'update-notebook-manifest',
      'update-hyperliquid-feed-manifest',
      'generate-whitepaper-replay-workflows',
    ]) {
      expect(repoFileExists(`packages/scripts/src/torghut/${command}.ts`)).toBe(false)
    }
    expect(torghutBuildScript).toContain("from './image-builders'")
    expect(torghutWsBuildScript).toContain("from './image-builders'")
    expect(torghutWsBuildScript).toContain("buildTorghutImage('ws'")
    expect(torghutTaBuildScript).toContain("from './image-builders'")
    expect(torghutTaBuildScript).toContain("buildTorghutImage('ta'")
    expect(torghutHyperliquidFeedBuildScript).toContain("from './image-builders'")
    expect(torghutHyperliquidFeedBuildScript).toContain("buildTorghutImage('hyperliquid-feed'")

    expect(nixOciDeployScript).toContain("await run('nix', ['build', `.#${packageAttr}`")
    expect(nixOciDeployScript).toContain("await run('nix', pushArgs")
    expect(nixOciDeployScript).toContain("runCapture('crane', ['digest'")
    expect(nixOciDeployScript).toContain('buildNixOciBuildPlan')
    expect(nixOciDeployScript).toContain('inspectOciPlatforms')
    expect(nixOciDeployScript).toContain('Pushed Nix OCI image has no observable platform metadata')
    expect(nixOciDeployScript).toContain('platformDigests')
    expect(nixOciDeployScript).toContain('imageTarPath')
    expect(nixOciDeployScript).toContain('collectLockfileHashes')
    expect(nixOciDeployScript).toContain('collectToolVersions')
    expect(nixOciPlanScript).toContain('Nix OCI image pushes must stay in')
  })

  it('keeps Bumba image content independent from GitOps-only release commits', () => {
    const bumbaFlakeBlock = flake.match(
      /"bumba-image"\s*=\s*import \.\/nix\/images\/bumba\.nix \{([\s\S]*?)\n\s*\};/m,
    )?.[1]

    expect(bumbaImageModule).not.toContain('repoRevision')
    expect(bumbaImageModule).not.toContain('TEMPORAL_WORKER_BUILD_ID')
    expect(bumbaFlakeBlock).toBeDefined()
    expect(bumbaFlakeBlock).not.toContain('repoRevision')
    expect(readRepoFile('argocd/applications/bumba/deployment.yaml')).toContain('TEMPORAL_WORKER_BUILD_ID')
  })

  it('keeps Froussard Knative digest rollouts from respecting ignored live annotations during apply', () => {
    const match = productApplicationSet.match(/- name: froussard[\s\S]*?automation: manual/)
    expect(match).not.toBeNull()
    const froussardBlock = match?.[0] ?? ''
    expect(froussardBlock).toContain('syncOptions:')
    expect(froussardBlock).toContain('- ServerSideApply=true')
    expect(froussardBlock).toContain('- ApplyOutOfSyncOnly=true')
    expect(froussardBlock).not.toContain('- RespectIgnoreDifferences=true')
    expect(froussardKnativeService).toContain(
      'serving.knative.dev/creator: system:serviceaccount:argocd:argocd-application-controller',
    )
    expect(froussardKnativeService).toContain(
      'serving.knative.dev/lastModifier: system:serviceaccount:argocd:argocd-application-controller',
    )
  })

  it('disables AWS metadata lookups for the Attic S3 client without changing storage resources', () => {
    for (const manifest of [atticDeployment, atticGcCronJob]) {
      expect(manifest).toContain('name: AWS_REGION')
      expect(manifest).toContain('value: us-east-1')
      expect(manifest).toContain('name: AWS_DEFAULT_REGION')
      expect(manifest).toContain('name: AWS_EC2_METADATA_DISABLED')
      expect(manifest).toContain('value: "true"')
    }
    expect(atticDeployment).not.toContain('ObjectBucketClaim')
    expect(atticGcCronJob).not.toContain('ObjectBucketClaim')
  })
})
