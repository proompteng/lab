import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'bun:test'

import { matchesPaths } from '../../ci/affected-inputs'

const workflow = readFileSync(
  new URL('../../../../../.github/workflows/torghut-build-push.yaml', import.meta.url),
  'utf8',
)
const taWorkflow = readFileSync(
  new URL('../../../../../.github/workflows/torghut-ta-build-push.yaml', import.meta.url),
  'utf8',
)
const wsWorkflow = readFileSync(
  new URL('../../../../../.github/workflows/torghut-ws-build-push.yaml', import.meta.url),
  'utf8',
)
const hyperliquidFeedWorkflow = readFileSync(
  new URL('../../../../../.github/workflows/torghut-hyperliquid-feed-build-push.yaml', import.meta.url),
  'utf8',
)
const webullFeedWorkflow = readFileSync(
  new URL('../../../../../.github/workflows/torghut-webull-feed-build-push.yaml', import.meta.url),
  'utf8',
)
const notebookWorkflow = readFileSync(
  new URL('../../../../../.github/workflows/torghut-notebook-build-push.yaml', import.meta.url),
  'utf8',
)
const signalPublisherWorkflow = readFileSync(
  new URL('../../../../../.github/workflows/signal-publisher-build-push.yml', import.meta.url),
  'utf8',
)
const notebookCiWorkflow = readFileSync(
  new URL('../../../../../.github/workflows/torghut-notebooks-ci.yml', import.meta.url),
  'utf8',
)
const ciWorkflow = readFileSync(new URL('../../../../../.github/workflows/torghut-ci.yml', import.meta.url), 'utf8')
const pullRequestWorkflow = readFileSync(
  new URL('../../../../../.github/workflows/pull-request.yml', import.meta.url),
  'utf8',
)
const arcApplication = readFileSync(
  new URL('../../../../../argocd/applications/arc/application.yaml', import.meta.url),
  'utf8',
)

const pathPatternIndex = (pattern: string): number =>
  workflow.split('\n').findIndex((line) => line.trim() === `- '${pattern}'`)

const pathPatternOccurrences = (pattern: string): number =>
  workflow.split('\n').filter((line) => line.trim() === `- '${pattern}'`).length

const ciPathPatternIndex = (pattern: string): number =>
  ciWorkflow.split('\n').findIndex((line) => line.trim() === `- '${pattern}'`)

const pushPathPatterns = (source: string): string[] => {
  const trigger = source.match(/^  push:\n([\s\S]*?)(?=^  (?:pull_request|workflow_dispatch):)/m)?.[1] ?? ''
  return [...trigger.matchAll(/^\s+- '([^']+)'$/gm)].map((match) => match[1]!)
}

const torghutCoBuildPaths = [
  'services/torghut/**',
  '!services/torghut/tests/**',
  'packages/scripts/src/torghut/**',
  '!packages/scripts/src/torghut/__tests__/**',
  '!packages/scripts/src/torghut/**/*.test.ts',
  'services/dorvud/gradle/**',
  'services/dorvud/gradlew',
  'services/dorvud/gradle.properties',
  'services/dorvud/settings.gradle.kts',
  'services/dorvud/build.gradle.kts',
  'services/dorvud/platform/**',
  '!services/dorvud/platform/src/test/**',
  '!services/dorvud/platform/README.md',
  'services/dorvud/technical-analysis/**',
  '!services/dorvud/technical-analysis/src/test/**',
  '!services/dorvud/technical-analysis/README.md',
  'services/dorvud/technical-analysis-flink/**',
  '!services/dorvud/technical-analysis-flink/src/test/**',
  '!services/dorvud/technical-analysis-flink/README.md',
  'services/dorvud/websockets/**',
  '!services/dorvud/websockets/src/test/**',
  '!services/dorvud/websockets/README.md',
  'services/signal-publisher/**',
  '!services/signal-publisher/README.md',
  'tsconfig.base.json',
  'nix/packages.nix',
  'nix/images/torghut.nix',
  'nix/images/torghut-notebook.nix',
  'nix/images/torghut-ta.nix',
  'nix/images/dorvud-jvm-service.nix',
  'nix/images/torghut-ws.nix',
  'nix/images/signal-publisher.nix',
  'nix/images/bun-workspace-service.nix',
  'nix/images/bun-workspace-deps-source.nix',
  'nix/images/bun-workspace-deps-source.test.sh',
  'nix/images/prune-bun-dependency-metadata.sh',
  'services/torghut/uv.lock',
  'flake.nix',
  'flake.lock',
  'bun.lock',
  'bunfig.toml',
  '.npmrc',
  'patches/**',
  'package.json',
  'argocd/applications/torghut/**',
  '!argocd/applications/torghut/**/README.md',
  'argocd/applications/torghut-options/**',
  'argocd/applications/torghut-hyperliquid-runtime/**',
] as const

describe('torghut build-push workflow', () => {
  it('uses one co-build trigger union for every Torghut Warehouse image', () => {
    for (const source of [workflow, notebookWorkflow, taWorkflow, wsWorkflow, signalPublisherWorkflow]) {
      expect(pushPathPatterns(source).sort()).toEqual([...torghutCoBuildPaths].sort())
    }
  })

  it('excludes test-only and unpackaged README inputs from Torghut cohort and feed builds', () => {
    for (const source of [workflow, notebookWorkflow, taWorkflow, wsWorkflow, signalPublisherWorkflow]) {
      const patterns = pushPathPatterns(source)
      for (const excluded of [
        'services/torghut/tests/test_decision.py',
        'services/signal-publisher/README.md',
        'services/dorvud/platform/src/test/kotlin/ai/proompteng/dorvud/platform/PlatformTest.kt',
        'services/dorvud/platform/README.md',
        'services/dorvud/technical-analysis/src/test/kotlin/ai/proompteng/dorvud/ta/TaTest.kt',
        'services/dorvud/technical-analysis/README.md',
        'services/dorvud/technical-analysis-flink/src/test/kotlin/ai/proompteng/dorvud/ta/FlinkTest.kt',
        'services/dorvud/technical-analysis-flink/README.md',
        'services/dorvud/websockets/src/test/kotlin/ai/proompteng/dorvud/ws/WsTest.kt',
        'services/dorvud/websockets/README.md',
        'argocd/applications/torghut/ta/README.md',
        'apps/landing/package.json',
      ]) {
        expect(matchesPaths(excluded, patterns), excluded).toBe(false)
      }
      for (const included of [
        'services/torghut/README.md',
        'services/torghut/app/main.py',
        'services/dorvud/websockets/src/main/kotlin/ai/proompteng/dorvud/ws/Main.kt',
        'services/signal-publisher/package.json',
        'tsconfig.base.json',
        'nix/packages.nix',
        'package.json',
      ]) {
        expect(matchesPaths(included, patterns), included).toBe(true)
      }
    }

    for (const [source, feed] of [
      [hyperliquidFeedWorkflow, 'hyperliquid-feed'],
      [webullFeedWorkflow, 'webull-feed'],
    ] as const) {
      const patterns = pushPathPatterns(source)
      for (const excluded of [
        'services/dorvud/platform/src/test/kotlin/PlatformTest.kt',
        'services/dorvud/platform/README.md',
        `services/dorvud/${feed}/src/test/kotlin/FeedTest.kt`,
        `services/dorvud/${feed}/README.md`,
      ]) {
        expect(matchesPaths(excluded, patterns), `${feed}:${excluded}`).toBe(false)
      }
      for (const included of [
        'services/dorvud/platform/src/main/kotlin/Platform.kt',
        `services/dorvud/${feed}/src/main/kotlin/Feed.kt`,
      ]) {
        expect(matchesPaths(included, patterns), `${feed}:${included}`).toBe(true)
      }
    }
  })

  it('publishes the core Torghut image from main-owned inputs only', () => {
    const ownedPatterns = ['services/torghut/**', 'packages/scripts/src/torghut/**', 'nix/images/torghut.nix']

    for (const pattern of ownedPatterns) {
      expect(pathPatternOccurrences(pattern)).toBe(1)
    }
    for (const sharedPath of ['packages/scripts/src/shared/cli.ts', 'packages/scripts/src/shared/git.ts']) {
      expect(pathPatternOccurrences(sharedPath)).toBe(0)
    }

    expect(workflow).not.toContain('\n  pull_request:')
    const scriptsInclude = pathPatternIndex('packages/scripts/src/torghut/**')
    expect(pathPatternIndex('!packages/scripts/src/torghut/__tests__/**')).toBeGreaterThan(scriptsInclude)
    expect(pathPatternIndex('!packages/scripts/src/torghut/**/*.test.ts')).toBeGreaterThan(scriptsInclude)
    for (const workflowOnlyPath of [
      '.github/workflows/torghut-build-push.yaml',
      '.github/workflows/nix-oci-build-common.yml',
      '.github/actions/setup-nix-toolchain/**',
      'nix/oci-push.sh',
    ]) {
      expect(pathPatternIndex(workflowOnlyPath)).toBe(-1)
    }
  })

  it('excludes script tests from Torghut service CI', () => {
    const scriptsInclude = ciPathPatternIndex('packages/scripts/src/torghut/**')
    const testsExclude = ciPathPatternIndex('!packages/scripts/src/torghut/__tests__/**')
    const testFilesExclude = ciPathPatternIndex('!packages/scripts/src/torghut/**/*.test.ts')

    expect(scriptsInclude).toBeGreaterThan(-1)
    expect(testsExclude).toBeGreaterThan(scriptsInclude)
    expect(testFilesExclude).toBeGreaterThan(scriptsInclude)
    expect(ciPathPatternIndex('.github/workflows/torghut-build-push.yaml')).toBe(-1)
  })

  it('does not run Torghut CI again on workflow-only pushes', () => {
    expect(pushPathPatterns(ciWorkflow)).not.toContain('.github/workflows/torghut-ci.yml')
  })

  it('does not use actions/cache on the ARC-backed build runner', () => {
    expect(workflow).not.toContain('uses: actions/cache@v4')
  })

  it('finishes the active publish while coalescing later pushes', () => {
    expect(workflow).toContain('group: torghut-build-${{ github.ref }}')
    expect(workflow).toContain('cancel-in-progress: false')
    expect(workflow).not.toContain('cancel-in-progress: true')
  })

  it('routes the core Torghut image through the shared Nix OCI workflow', () => {
    expect(workflow).toContain('uses: ./.github/workflows/nix-oci-build-common.yml')
    expect(workflow).toContain('image_name: torghut')
    expect(workflow).toContain('package_attr: torghut-image')
    expect(workflow).toContain('tag: sha-${{ github.sha }}')
    expect(workflow).toContain('publish_on_dispatch: true')
    expect(workflow).toContain('publish_kargo_tag: true')
    expect(workflow).not.toContain('release_artifact_name:')
    expect(workflow).not.toContain('docker/setup-buildx-action')
    expect(workflow).not.toContain('docker/build-push-action')
    expect(workflow).not.toContain('docker buildx')
  })

  it('publishes the core Torghut image through a main-only Kargo alias', () => {
    expect(workflow).toContain('publish_kargo_tag: true')
    expect(workflow).not.toContain('release_artifact_name:')
  })

  it('publishes and contracts TA and WS images through the shared Nix OCI workflow', () => {
    const serviceWorkflows = [
      {
        workflow: taWorkflow,
        servicePath: 'services/dorvud/technical-analysis-flink/**',
        imageName: 'torghut-ta',
        packageAttr: 'torghut-ta-image',
      },
      {
        workflow: wsWorkflow,
        servicePath: 'services/dorvud/websockets/**',
        imageName: 'torghut-ws',
        packageAttr: 'torghut-ws-image',
      },
    ]

    for (const { workflow: serviceWorkflow, servicePath, imageName, packageAttr } of serviceWorkflows) {
      expect(serviceWorkflow).toContain('push:')
      expect(serviceWorkflow).toContain(`- '${servicePath}'`)
      expect(serviceWorkflow).toContain("- 'services/dorvud/platform/**'")
      expect(serviceWorkflow).toContain("- 'services/dorvud/settings.gradle.kts'")
      expect(serviceWorkflow).toContain("- 'flake.nix'")
      expect(serviceWorkflow).not.toContain("- 'services/dorvud/**'")
      expect(serviceWorkflow).not.toContain('workflow_run:')
      expect(serviceWorkflow).toContain("github.event_name == 'push'")
      expect(serviceWorkflow).toContain('uses: ./.github/workflows/nix-oci-build-common.yml')
      expect(serviceWorkflow).toContain(`image_name: ${imageName}`)
      expect(serviceWorkflow).toContain(`package_attr: ${packageAttr}`)
      expect(serviceWorkflow).toContain('publish_kargo_tag: true')
      expect(serviceWorkflow).not.toContain('release_artifact_name:')
      expect(serviceWorkflow).not.toContain('docker/setup-qemu-action')
      expect(serviceWorkflow).not.toContain('docker/setup-buildx-action')
      expect(serviceWorkflow).not.toContain('docker buildx')
    }
  })

  it('builds Hyperliquid feed images only for feed or shared Dorvud changes', () => {
    expect(hyperliquidFeedWorkflow).toContain('push:')
    expect(hyperliquidFeedWorkflow).toContain("- 'services/dorvud/hyperliquid-feed/**'")
    expect(hyperliquidFeedWorkflow).toContain("- 'services/dorvud/platform/**'")
    expect(hyperliquidFeedWorkflow).toContain("- 'services/dorvud/settings.gradle.kts'")
    expect(hyperliquidFeedWorkflow).toContain("- 'argocd/applications/torghut-hyperliquid-feed/**'")
    for (const coBuildPath of [
      'argocd/applications/torghut/**',
      'argocd/applications/torghut-options/**',
      'argocd/applications/torghut-hyperliquid-runtime/**',
    ]) {
      expect(hyperliquidFeedWorkflow).not.toContain(`- '${coBuildPath}'`)
    }
    expect(hyperliquidFeedWorkflow).not.toContain("- 'flake.nix'")
    expect(hyperliquidFeedWorkflow).not.toContain("- 'nix/oci-release-contract.sh'")
    expect(hyperliquidFeedWorkflow).not.toContain("- 'services/dorvud/**'")
    expect(hyperliquidFeedWorkflow).not.toContain('workflow_run:')
    expect(hyperliquidFeedWorkflow).toContain("github.event_name == 'push'")
    expect(hyperliquidFeedWorkflow).toContain('uses: ./.github/workflows/nix-oci-build-common.yml')
    expect(hyperliquidFeedWorkflow).toContain('image_name: torghut-hyperliquid-feed')
    expect(hyperliquidFeedWorkflow).toContain('package_attr: torghut-hyperliquid-feed-image')
    expect(hyperliquidFeedWorkflow).toContain('publish_kargo_tag: true')
    expect(hyperliquidFeedWorkflow).not.toContain('release_artifact_name:')
    expect(hyperliquidFeedWorkflow).not.toContain('docker/setup-buildx-action')
    expect(hyperliquidFeedWorkflow).not.toContain('docker buildx')
  })

  it('builds the dedicated Torghut notebook image for Kargo discovery', () => {
    expect(notebookWorkflow).toContain('image_name: torghut-notebook')
    expect(notebookWorkflow).toContain('package_attr: torghut-notebook-image')
    expect(notebookWorkflow).toContain('publish_kargo_tag: true')
    expect(notebookWorkflow).not.toContain('release_artifact_name:')
    expect(notebookWorkflow).toContain("- 'services/torghut/**'")
    expect(notebookWorkflow).toContain("- 'nix/images/torghut-notebook.nix'")
    expect(notebookWorkflow).toContain(
      "latest: ${{ (github.event_name == 'push' || github.event_name == 'workflow_dispatch') && github.ref == 'refs/heads/main' }}",
    )
    expect(notebookCiWorkflow.match(/- 'services\/torghut\/app\/__init__\.py'/g)).toHaveLength(2)
    expect(notebookCiWorkflow.match(/- 'services\/torghut\/scripts\/start_torghut_notebook\.sh'/g)).toHaveLength(2)
  })

  it('defines native amd64 and arm64 GitHub runner scale sets for Torghut image builds', () => {
    expect(arcApplication).toContain('runnerScaleSetName: arc-amd64')
    expect(arcApplication).toContain('- arc-amd64')
    expect(arcApplication).toContain('kubernetes.io/arch: amd64')
    expect(arcApplication).toContain('runnerScaleSetName: arc-arm64')
    expect(arcApplication).toContain('- arc-arm64')
    expect(arcApplication).toContain('kubernetes.io/arch: arm64')
  })

  it('keeps manifest-only release CI free of package install overhead', () => {
    const releaseManifestJob = ciWorkflow.indexOf('release-manifests:')
    const nextJob = ciWorkflow.indexOf('\n  pyright:', releaseManifestJob)
    const releaseManifestJobBody = ciWorkflow.slice(releaseManifestJob, nextJob)

    expect(releaseManifestJob).toBeGreaterThan(-1)
    expect(releaseManifestJobBody).toContain('name: Verify source image digest contract')
    expect(releaseManifestJobBody).not.toContain('TORGHUT_COMMIT')
    expect(releaseManifestJobBody).toContain('TORGHUT_TA_COMMIT')
    expect(releaseManifestJobBody).toContain('TORGHUT_WS_COMMIT')
    expect(releaseManifestJobBody).not.toContain('oven-sh/setup-bun')
    expect(releaseManifestJobBody).not.toContain('actions/cache@v4')
    expect(releaseManifestJobBody).not.toContain('bun install')
  })

  it('keeps Convex admin credentials out of pull-request validation', () => {
    expect(pullRequestWorkflow).not.toContain('CONVEX_SELF_HOSTED_URL')
    expect(pullRequestWorkflow).not.toContain('CONVEX_SELF_HOSTED_ADMIN_KEY')
  })

  it('runs the landing Playwright accessibility suite in pull-request validation', () => {
    const landingStep = pullRequestWorkflow.indexOf('- name: Run landing validation')
    const validationStep = pullRequestWorkflow.indexOf('- name: Run selected validation')
    const landingValidation = pullRequestWorkflow.slice(landingStep, validationStep)
    const browserInstall = landingValidation.indexOf('node .github/scripts/install-tengri-chromium.mjs')
    const accessibilitySuite = landingValidation.indexOf('bun run --cwd apps/landing test:e2e')

    expect(landingStep).toBeGreaterThan(-1)
    expect(validationStep).toBeGreaterThan(landingStep)
    expect(browserInstall).toBeGreaterThan(-1)
    expect(accessibilitySuite).toBeGreaterThan(browserInstall)
  })

  it('gates release manifest-only CI on digest-pinned multi-arch image contracts', () => {
    const releaseManifestJob = ciWorkflow.indexOf('release-manifests:')
    const buildContractStep = ciWorkflow.indexOf('name: Verify source image digest contract', releaseManifestJob)
    const releaseManifestJobBody = ciWorkflow.slice(
      releaseManifestJob,
      ciWorkflow.indexOf('\n  pyright:', releaseManifestJob),
    )

    expect(buildContractStep).toBeGreaterThan(releaseManifestJob)
    expect(releaseManifestJobBody).toContain('runs-on: arc-amd64')
    expect(releaseManifestJobBody).not.toContain('runs-on: arc-arm64')
    expect(releaseManifestJobBody).toContain('registry.ide-newton.ts.net, which is only')
    expect(releaseManifestJobBody).not.toContain('knative-service')
    expect(releaseManifestJobBody).not.toContain('scheduler-deployment')
    expect(releaseManifestJobBody).toContain('argocd/applications/torghut/ta/flinkdeployment.yaml')
    expect(releaseManifestJobBody).toContain('argocd/applications/torghut/ws/deployment.yaml')
    expect(releaseManifestJobBody).toContain('registry.ide-newton.ts.net/lab/torghut')
    expect(releaseManifestJobBody).toContain('registry.ide-newton.ts.net/lab/torghut-ta')
    expect(releaseManifestJobBody).toContain('registry.ide-newton.ts.net/lab/torghut-ws')
    expect(releaseManifestJobBody).toContain('uses: ./.github/actions/setup-nix-toolchain')
    expect(releaseManifestJobBody).toContain('nix run .#assert-oci-platforms -- "${image_ref}" linux/amd64 linux/arm64')
    expect(releaseManifestJobBody).not.toContain('docker buildx')
    expect(releaseManifestJobBody).toContain('release manifest pins a multi-arch image digest')
    expect(releaseManifestJobBody).not.toContain('gh run list')
    expect(releaseManifestJobBody).not.toContain('gh run view')
    expect(ciWorkflow).not.toContain('name: Require source commit Torghut CI')
    expect(ciWorkflow).not.toContain('--workflow torghut-ci.yml')
  })

  it('checks changed image receipts while allowing config-only changes after old images expire', () => {
    const functionsStart = ciWorkflow.indexOf('          resolve_source_sha() {')
    const functionsEnd = ciWorkflow.indexOf('          verified_any=false', functionsStart)
    const functions = ciWorkflow.slice(functionsStart, functionsEnd)
    const directory = mkdtempSync(join(tmpdir(), 'torghut-image-contract-'))
    const before = join(directory, 'before.yaml')
    const current = join(directory, 'current.yaml')
    const receiptCalls = join(directory, 'receipt-calls')
    const manifest = (digest: string, source: string, nonce: number) =>
      `spec:\n  image: registry.test/lab/ta@sha256:${digest}\n  env:\n    - name: TORGHUT_TA_COMMIT\n      value: ${source}\n  restartNonce: ${nonce}\n`
    const script = `
      git() {
        case "$1" in
          cat-file) test -f "$BEFORE_MANIFEST" ;;
          show) cat "$BEFORE_MANIFEST" ;;
          *) return 99 ;;
        esac
      }
      nix() { printf '%s\\n' "$*" >> "$RECEIPT_CALLS"; return 42; }
      diff_base=base
      ${functions}
      verify_image_contract TA "$1" TORGHUT_TA_COMMIT registry.test/lab/ta
    `
    try {
      for (const scenario of ['config', 'digest', 'source', 'new', 'invalid']) {
        rmSync(receiptCalls, { force: true })
        const digest = scenario === 'invalid' ? 'invalid' : 'a'.repeat(64)
        writeFileSync(before, manifest(digest, '1'.repeat(40), 3))
        writeFileSync(
          current,
          manifest(scenario === 'digest' ? 'b'.repeat(64) : digest, (scenario === 'source' ? '2' : '1').repeat(40), 4),
        )
        const result = Bun.spawnSync(['bash', '-euo', 'pipefail', '-c', script, '--', current], {
          env: {
            ...process.env,
            BEFORE_MANIFEST: scenario === 'new' ? join(directory, 'missing.yaml') : before,
            RECEIPT_CALLS: receiptCalls,
          },
        })
        expect(result.exitCode, scenario).toBe(scenario === 'config' ? 0 : scenario === 'invalid' ? 1 : 42)
        expect(existsSync(receiptCalls), scenario).toBe(!['config', 'invalid'].includes(scenario))
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('checks the live TA and archive image receipts and enforces parity', () => {
    const releaseManifestJobBody = ciWorkflow.slice(
      ciWorkflow.indexOf('release-manifests:'),
      ciWorkflow.indexOf('\n  pyright:'),
    )
    expect(releaseManifestJobBody).not.toContain('ta-sim')
    const cohort = releaseManifestJobBody.slice(releaseManifestJobBody.indexOf('torghut/(ta|market-data-archive)'))
    const checks = cohort.split('\n').map((line) => line.trim().replace(/\s*\\$/, ''))
    for (const [label, directory] of [
      ['Torghut TA', 'ta'],
      ['Bayn market-data archive', 'market-data-archive'],
    ]) {
      const start = checks.indexOf('"' + label + '"')
      expect(checks.slice(start - 1, start + 4)).toEqual([
        'verify_image_contract',
        '"' + label + '"',
        'argocd/applications/torghut/' + directory + '/flinkdeployment.yaml',
        'TORGHUT_TA_COMMIT',
        'registry.ide-newton.ts.net/lab/torghut-ta',
      ])
    }
    const parity = checks.indexOf('assert_image_contract_parity')
    expect(checks.slice(parity, parity + 5)).toEqual([
      'assert_image_contract_parity',
      'TORGHUT_TA_COMMIT',
      'registry.ide-newton.ts.net/lab/torghut-ta',
      'argocd/applications/torghut/ta/flinkdeployment.yaml',
      'argocd/applications/torghut/market-data-archive/flinkdeployment.yaml',
    ])
    expect(releaseManifestJobBody).toContain('if [ "${source_sha}" != "${reference_source_sha}" ]; then')
    expect(releaseManifestJobBody).toContain('if [ "${image_ref}" != "${reference_image_ref}" ]; then')
  })

  it('shards the expensive autoresearch runner tests in Torghut CI', () => {
    const autoresearchJob = ciWorkflow.indexOf('pytest-autoresearch-runner:')
    const nextJob = ciWorkflow.indexOf('\n  lint-and-tests:', autoresearchJob)
    const autoresearchJobBody = ciWorkflow.slice(autoresearchJob, nextJob)

    expect(autoresearchJob).toBeGreaterThan(-1)
    expect(autoresearchJobBody).toContain('name: Pytest autoresearch runner ${{ matrix.shard }}')
    expect(autoresearchJobBody).toContain('shard: [0, 1]')
    expect(autoresearchJobBody).toContain('SHARD_TOTAL: 2')
    expect(autoresearchJobBody).toContain('uv run --frozen pytest --collect-only -q tests/autoresearch_runner')
    expect(autoresearchJobBody).toContain('EXPECTED_COUNT_MISMATCH:%d')
    expect(autoresearchJobBody).toContain('name: torghut-coverage-autoresearch-runner-${{ matrix.shard }}')
    expect(autoresearchJobBody).not.toContain('name: torghut-coverage-autoresearch-runner\n')
  })

  it('requires mutation-fencing tests and coverage before the aggregate passes', () => {
    const postgresJobStart = ciWorkflow.indexOf('\n  postgres-cas:')
    const postgresJobEnd = ciWorkflow.indexOf('\n  pytest-shards:', postgresJobStart)
    const postgresJobBody = ciWorkflow.slice(postgresJobStart, postgresJobEnd)

    expect(postgresJobStart).toBeGreaterThan(-1)
    expect(postgresJobEnd).toBeGreaterThan(postgresJobStart)
    expect(postgresJobBody).toContain('name: PostgreSQL mutation fencing CAS')
    expect(postgresJobBody).toContain('image: postgres:17-bookworm')
    expect(postgresJobBody).toContain('--health-cmd "pg_isready -U torghut -d torghut_test"')
    expect(postgresJobBody).toContain(
      'TORGHUT_TEST_POSTGRES_DSN: postgresql+psycopg://torghut:torghut@127.0.0.1:5432/torghut_test',
    )
    expect(postgresJobBody).toContain('${TORGHUT_TEST_POSTGRES_DSN:?')
    expect(postgresJobBody).toContain('uv run --frozen pytest -q')
    expect(postgresJobBody).toContain('COVERAGE_FILE: .coverage.postgres-cas')
    expect(postgresJobBody.split('\n').map((line) => line.trim())).toContain('--cov \\')
    expect(postgresJobBody).toContain('--cov-branch')
    expect(postgresJobBody).toContain('--cov-fail-under=0')
    expect(postgresJobBody).toContain('--cov-report=')
    expect(postgresJobBody).toContain('if: always()')
    expect(postgresJobBody).toContain('name: torghut-coverage-postgres-cas')
    expect(postgresJobBody).toContain('path: services/torghut/.coverage.postgres-cas')
    expect(postgresJobBody).toContain('if-no-files-found: error')
    expect(postgresJobBody).toContain('include-hidden-files: true')
    expect(postgresJobBody).toContain('tests/execution/test_decision_submission_claims_postgres.py')
    expect(postgresJobBody).toContain('tests/execution/test_decision_submission_claim_identity_races_postgres.py')
    expect(postgresJobBody).toContain('tests/execution/test_broker_mutation_receipts_postgres.py')
    expect(postgresJobBody).toContain('tests/execution/test_broker_mutation_linked_receipts_postgres.py')
    expect(postgresJobBody).toContain('tests/execution/test_broker_mutation_receipt_boundaries_postgres.py')
    expect(postgresJobBody).toContain('tests/execution/test_linked_submission_terminal_postgres.py')
    expect(postgresJobBody).toContain('tests/trading/test_strategy_capital_authority_postgres.py')
    expect(postgresJobBody).not.toContain('-n auto')

    const aggregateStart = ciWorkflow.indexOf('\n  lint-and-tests:')
    const aggregateEnd = ciWorkflow.indexOf('\n  quality-signals:', aggregateStart)
    const aggregateBody = ciWorkflow.slice(aggregateStart, aggregateEnd)

    expect(aggregateBody).toContain('- postgres-cas')
    expect(aggregateBody).toContain('needs.postgres-cas.result')
    expect(aggregateBody).toContain('pattern: torghut-coverage-*')
    expect(aggregateBody).toContain('merge-multiple: true')
    expect(aggregateBody).toContain('coverage_files=(.coverage.*)')
    expect(aggregateBody).toContain('python -m coverage combine "${coverage_files[@]}"')
    expect(aggregateBody).toContain('python -m coverage report --fail-under=70')
    expect(aggregateBody).toContain('scripts/check_diff_coverage.py --coverage-xml coverage.xml --threshold 80')
  })

  it('shards primary Torghut pytest by collected test node instead of file list', () => {
    const pytestShardJob = ciWorkflow.indexOf('pytest-shards:')
    const nextJob = ciWorkflow.indexOf('\n  pytest-autoresearch-runner:', pytestShardJob)
    const pytestShardJobBody = ciWorkflow.slice(pytestShardJob, nextJob)

    expect(pytestShardJob).toBeGreaterThan(-1)
    expect(pytestShardJobBody).toContain('name: Pytest shard ${{ matrix.shard }}')
    expect(pytestShardJobBody).toContain('shard: [0, 1, 2, 3]')
    expect(pytestShardJobBody).toContain('SHARD_TOTAL: 4')
    expect(pytestShardJobBody).toContain(
      'uv run --frozen pytest --collect-only -q tests --ignore=tests/autoresearch_runner',
    )
    expect(pytestShardJobBody).not.toContain('EXPECTED_MIN_COUNT_MISMATCH')
    expect(pytestShardJobBody).toContain('"${TEST_NODES[@]}"')
    expect(pytestShardJobBody).not.toContain("find tests -name 'test_*.py'")
    expect(pytestShardJobBody).not.toContain('"${TEST_FILES[@]}"')
  })

  it('does not cancel main source CI while release promotion verifies the image contract', () => {
    expect(ciWorkflow).toContain(
      "group: torghut-ci-${{ github.event_name == 'pull_request' && github.event.pull_request.number || github.sha }}",
    )
    expect(ciWorkflow).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}")
  })
})
