import { mkdtempSync, readFileSync, rmSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'

import { expect, test } from 'bun:test'
import YAML from 'yaml'

const source = '1'.repeat(40)
const runId = '123456'
const workflow = YAML.parse(
  readFileSync(new URL('../../../../.github/workflows/bayn-build-push.yml', import.meta.url), 'utf8'),
)
const brokerValidation = YAML.parse(
  readFileSync(new URL('../../../../.github/workflows/bayn-broker-feed-validation.yml', import.meta.url), 'utf8'),
)
const steps = workflow.jobs['publish-cohort'].steps
const verify = steps.find((step: { name?: string }) => step.name?.startsWith('Verify every immutable image')).run
const publish = steps.find((step: { name?: string }) => step.name === 'Publish the verified cohort for Kargo').run
const digests = {
  bayn: `sha256:${'a'.repeat(64)}`,
  'bayn-research': `sha256:${'b'.repeat(64)}`,
  'bayn-broker-feed': `sha256:${'c'.repeat(64)}`,
}
const imageJobs = ['image', 'research-image', 'broker-feed-image']

test('one cohort publisher prepares all indexes without weakening terminal or discovery gates', () => {
  const cohort = workflow.jobs['publish-cohort']
  expect(cohort.needs).toEqual(['changes', 'validation', 'broker-feed-validation', ...imageJobs])
  expect(cohort['runs-on']).toBe('arc-amd64')
  expect(cohort['timeout-minutes']).toBe(15)
  expect(cohort.env).toEqual({ KARGO_TAG: 'kargo-sha-${{ github.sha }}-run-${{ github.run_id }}' })
  const cohortIfExpression = String(cohort.if).replace(/\bneeds\.([a-z0-9-]+)\b/g, "needs['$1']")
  const evaluateCohortIf = (
    overrides: Partial<{
      failure: boolean
      cancelled: boolean
      image: string
      brokerFeed: string
      validation: string
      brokerFeedValidation: string
      imageResult: string
      researchResult: string
      brokerFeedImageResult: string
    }> = {},
  ) =>
    Boolean(
      runInNewContext(cohortIfExpression, {
        failure: () => overrides.failure ?? false,
        cancelled: () => overrides.cancelled ?? false,
        needs: {
          changes: { outputs: { image: overrides.image ?? 'true', broker_feed: overrides.brokerFeed ?? 'true' } },
          validation: { result: overrides.validation ?? 'success' },
          'broker-feed-validation': { result: overrides.brokerFeedValidation ?? 'success' },
          image: { result: overrides.imageResult ?? 'success' },
          'research-image': { result: overrides.researchResult ?? 'success' },
          'broker-feed-image': { result: overrides.brokerFeedImageResult ?? 'success' },
        },
      }),
    )
  expect(evaluateCohortIf()).toBe(true)
  expect(evaluateCohortIf({ brokerFeed: 'false', brokerFeedValidation: 'skipped' })).toBe(true)
  expect(evaluateCohortIf({ brokerFeed: 'true', brokerFeedValidation: 'skipped' })).toBe(false)
  expect(evaluateCohortIf({ brokerFeedValidation: 'failure' })).toBe(false)
  expect(evaluateCohortIf({ validation: 'failure' })).toBe(false)
  expect(evaluateCohortIf({ imageResult: 'failure' })).toBe(false)
  expect(evaluateCohortIf({ researchResult: 'failure' })).toBe(false)
  expect(evaluateCohortIf({ brokerFeedImageResult: 'failure' })).toBe(false)
  expect(evaluateCohortIf({ image: 'false' })).toBe(false)
  expect(evaluateCohortIf({ failure: true })).toBe(false)
  expect(evaluateCohortIf({ cancelled: true })).toBe(false)
  const prepareIndex = steps.findIndex((step: { id?: string }) => step.id === 'indexes')
  const preparation = steps[prepareIndex]
  expect(preparation.run).toBe('bun run packages/scripts/src/bayn/prepare-image-cohort.ts')
  expect(preparation.env).toEqual({
    BAYN_BUILD_RESULT: '${{ needs.image.result }}',
    RESEARCH_BUILD_RESULT: '${{ needs.research-image.result }}',
    BROKER_FEED_BUILD_RESULT: '${{ needs.broker-feed-image.result }}',
  })
  const verification = steps[prepareIndex + 1]
  const artifact = steps[prepareIndex + 2]
  const sourceGuard = steps[prepareIndex + 3]
  const discovery = steps[prepareIndex + 4]
  expect(verification.run).toBe(verify)
  expect(artifact.uses).toBe('actions/upload-artifact@v6')
  expect(artifact.with).toEqual({
    name: 'bayn-image-cohort',
    path: 'bayn-image-cohort.json',
    'if-no-files-found': 'error',
    'retention-days': 3,
  })
  expect(sourceGuard.run).toBe('bash packages/scripts/src/bayn/verify-publication-source.sh')
  expect(discovery.run).toBe(publish)
  const outputs = {
    BAYN_DIGEST: '${{ steps.indexes.outputs.bayn_digest }}',
    RESEARCH_DIGEST: '${{ steps.indexes.outputs.research_digest }}',
    BROKER_FEED_DIGEST: '${{ steps.indexes.outputs.broker_feed_digest }}',
  }
  expect(verification.env).toEqual(outputs)
  expect(discovery.env).toEqual(outputs)
  expect(cohort['continue-on-error']).toBeUndefined()
  for (const gate of [preparation, verification, artifact, sourceGuard, discovery]) {
    expect(gate.if).toBeUndefined()
    expect(gate['continue-on-error']).toBeUndefined()
  }
})

test('native image jobs prepare only platform tags', () => {
  expect(workflow.jobs['broker-feed-validation']).toMatchObject({
    needs: 'changes',
    if: "needs.changes.outputs.image == 'true' && needs.changes.outputs.broker_feed == 'true'",
    uses: './.github/workflows/bayn-broker-feed-validation.yml',
  })
  expect(workflow.jobs['broker-feed-validation'].concurrency?.['cancel-in-progress']).toBe(true)
  for (const member of imageJobs) {
    const image = workflow.jobs[member]
    expect(image.uses).toBe('./.github/workflows/nix-oci-build-common.yml')
    expect(image.with).toMatchObject({
      tmpfs: false,
      publish_index: false,
      publish_kargo_tag: false,
      publish_on_dispatch: false,
      latest: false,
      source_revision: '${{ github.sha }}',
    })
    expect(image['continue-on-error']).toBeUndefined()
  }
})

test('cohort platform builds use the warm 64Gi tmpfs arc-amd64 and arc-arm64 runner pools', () => {
  const common = YAML.parse(
    readFileSync(new URL('../../../../.github/workflows/nix-oci-build-common.yml', import.meta.url), 'utf8'),
  )
  const arc = YAML.parse(
    readFileSync(new URL('../../../../argocd/applications/arc/application.yaml', import.meta.url), 'utf8'),
  )
  const expression = String(common.jobs['build-platform']['runs-on']).replace(/^\$\{\{\s*|\s*\}\}$/g, '')
  const matrix = common.jobs['build-platform'].strategy.matrix.include as Array<{ arch: string; runner: string }>

  for (const member of imageJobs) {
    const inputs = {
      tmpfs: Boolean(workflow.jobs[member].with.tmpfs),
      amd64_tmpfs_large: Boolean(workflow.jobs[member].with.amd64_tmpfs_large),
    }
    const labels = matrix.map((entry) =>
      runInNewContext(expression, {
        format: (_pattern: string, runner: string, suffix: string) => runner + suffix,
        inputs,
        matrix: entry,
      }),
    )
    expect(labels).toEqual(['arc-amd64', 'arc-arm64'])
  }

  for (const label of ['arc-amd64', 'arc-arm64']) {
    const source = (
      arc.spec.sources as Array<{
        helm?: {
          valuesObject?: {
            runnerScaleSetName?: string
            minRunners?: number
            template?: {
              spec?: { volumes?: Array<{ name?: string; emptyDir?: { medium?: string; sizeLimit?: string } }> }
            }
          }
        }
      }>
    ).find((item) => item.helm?.valuesObject?.runnerScaleSetName === label)
    expect(source?.helm?.valuesObject?.minRunners).toBeGreaterThanOrEqual(5)
    expect(source?.helm?.valuesObject?.template?.spec?.volumes).toContainEqual({
      name: 'scratch',
      emptyDir: { medium: 'Memory', sizeLimit: '64Gi' },
    })
  }
})

test('Bayn retains the nonpublishing hosted broker validation', () => {
  expect(brokerValidation.on).toEqual({ workflow_call: null, workflow_dispatch: null })
  expect(Object.keys(brokerValidation.jobs)).toEqual(['verify'])
  expect(brokerValidation.jobs.verify['runs-on']).toBe('ubuntu-22.04')
  expect(brokerValidation.jobs.verify['timeout-minutes']).toBe(15)
  expect(
    brokerValidation.jobs.verify.steps.find((step: { uses?: string }) => step.uses === 'actions/setup-java@v4').with,
  ).toEqual({ distribution: 'temurin', 'java-version': 25, cache: 'gradle' })
  const reports = brokerValidation.jobs.verify.steps.find(
    (step: { uses?: string }) => step.uses === 'actions/upload-artifact@v6',
  )
  expect(reports.if).toBe('always()')
  expect(reports.with.path.trim().split('\n')).toEqual([
    'services/dorvud/platform/build/test-results/test/*.xml',
    'services/dorvud/platform/build/reports/tests/test/',
    'services/dorvud/websockets/build/test-results/test/*.xml',
    'services/dorvud/websockets/build/reports/tests/test/',
  ])
})

test.each([0, 23])('broker diagnostic logging preserves the exact Gradle targets and exit status %s', (exitCode) => {
  const directory = mkdtempSync(join(tmpdir(), 'bayn-broker-validation-'))
  try {
    const temporary = join(directory, 'temp')
    mkdirSync(temporary)
    writeFileSync(
      join(directory, 'gradlew'),
      '#!/bin/sh\nprintf "%s\\n" "$@" > "$RUNNER_TEMP/gradle-arguments"\nexit "$GRADLE_STATUS"\n',
      { mode: 0o755 },
    )
    const verify = brokerValidation.jobs.verify.steps.find(
      (step: { name?: string }) => step.name === 'Verify the broker feed and shared platform',
    )
    expect(verify['working-directory']).toBe('services/dorvud')
    const result = Bun.spawnSync(['bash', '-euo', 'pipefail', '-c', verify.run], {
      cwd: directory,
      env: { ...process.env, RUNNER_TEMP: temporary, GRADLE_STATUS: String(exitCode) },
    })
    expect(result.exitCode).toBe(exitCode)
    expect(readFileSync(join(temporary, 'gradle-arguments'), 'utf8').trim().split('\n')).toEqual([
      '--init-script',
      join(temporary, 'bayn-broker-test-logging.gradle'),
      ':platform:ktlintCheck',
      ':platform:test',
      ':websockets:ktlintCheck',
      ':websockets:test',
    ])
    const logging = readFileSync(join(temporary, 'bayn-broker-test-logging.gradle'), 'utf8')
    expect(logging).toContain("if (project.path == ':websockets')")
    expect(logging).toContain('maxParallelForks = 2')
    expect(logging).toContain("systemProperty 'junit.jupiter.execution.timeout.test.method.default', '90 s'")
    expect(logging).toContain("systemProperty 'junit.jupiter.execution.timeout.thread.mode.default', 'separate_thread'")
    expect(logging).toContain('exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL')
    for (const detail of ['showExceptions', 'showCauses', 'showStackTraces']) {
      expect(logging).toContain(`${detail} = true`)
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

const runStep = (script: string, directory: string, overrides: Record<string, string> = {}) =>
  Bun.spawnSync(
    [
      'bash',
      '-c',
      `
      bun() {
        printf '%s\\n' "$*" >> "$CI_CALLS"
        if [[ -n "\${FAIL_MEMBER:-}" && "$*" == *"/$FAIL_MEMBER@"* ]]; then return 17; fi
      }
      crane() {
        local revision="$GITHUB_SHA"
        if [[ "$2" = *"bayn-broker-feed@"* && -n "\${BROKER_SOURCE_OVERRIDE:-}" ]]; then
          revision="$BROKER_SOURCE_OVERRIDE"
        fi
        jq -n --arg source "$revision" --arg run "$GITHUB_RUN_ID" \
          '{annotations: {"org.opencontainers.image.revision": $source, "org.opencontainers.image.source": "https://github.com/proompteng/lab", "ai.proompteng.github-actions-run-id": $run, "ai.proompteng.github-actions-build-conclusion": "success"}}'
      }
      ${script}`,
    ],
    {
      cwd: directory,
      env: {
        ...process.env,
        GITHUB_SHA: source,
        GITHUB_RUN_ID: runId,
        BAYN_DIGEST: digests.bayn,
        RESEARCH_DIGEST: digests['bayn-research'],
        BROKER_FEED_DIGEST: digests['bayn-broker-feed'],
        KARGO_TAG: `kargo-sha-${source}-run-${runId}`,
        CI_CALLS: join(directory, 'calls'),
        ...overrides,
      },
    },
  )

test('verifies every source-bound cohort artifact before recording or publishing any discovery alias', () => {
  const directory = mkdtempSync(join(tmpdir(), 'bayn-cohort-'))
  try {
    expect(runStep(verify, directory).exitCode).toBe(0)
    expect(JSON.parse(readFileSync(join(directory, 'bayn-image-cohort.json'), 'utf8'))).toEqual({
      sourceRevision: source,
      runId,
      tradingDigest: digests.bayn,
      researchDigest: digests['bayn-research'],
      brokerFeedDigest: digests['bayn-broker-feed'],
    })
    const checked = readFileSync(join(directory, 'calls'), 'utf8').trim().split('\n')
    expect(checked).toHaveLength(3)
    expect(checked.every((call) => call.includes('oci.ts assert '))).toBe(true)
    expect(checked.every((call) => call.includes('--platform linux/amd64 --platform linux/arm64'))).toBe(true)
    expect(runStep(publish, directory).exitCode).toBe(0)
    const published = readFileSync(join(directory, 'calls'), 'utf8').trim().split('\n').slice(3)
    expect(published).toHaveLength(3)
    for (const [member, digest] of Object.entries(digests)) {
      expect(published).toContain(
        `run packages/scripts/src/shared/oci.ts publish-kargo-tag --image registry.ide-newton.ts.net/lab/${member} --reference registry.ide-newton.ts.net/lab/${member}@${digest} --kargo-tag kargo-sha-${source}-run-${runId}`,
      )
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test.each(Object.keys(digests))('a failing %s cannot be masked by a successful sibling', (member) => {
  const directory = mkdtempSync(join(tmpdir(), 'bayn-cohort-failure-'))
  try {
    for (const step of [verify, publish]) {
      writeFileSync(join(directory, 'calls'), '')
      expect(runStep(step, directory, { FAIL_MEMBER: member }).exitCode).toBe(17)
      expect(readFileSync(join(directory, 'calls'), 'utf8').trim().split('\n')).toHaveLength(3)
      expect(existsSync(join(directory, 'bayn-image-cohort.json'))).toBe(false)
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a mismatched broker-feed source fails verification without recording the cohort', () => {
  const directory = mkdtempSync(join(tmpdir(), 'bayn-cohort-'))
  try {
    expect(runStep(verify, directory, { BROKER_SOURCE_OVERRIDE: '2'.repeat(40) }).exitCode).not.toBe(0)
    expect(existsSync(join(directory, 'bayn-image-cohort.json'))).toBe(false)
    expect(readFileSync(join(directory, 'calls'), 'utf8')).not.toContain('publish-kargo-tag')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('Kargo rejects a collector from a different source, run, publisher or failed build', () => {
  const warehouse = YAML.parseAllDocuments(
    readFileSync(new URL('../../../../argocd/applications/kargo/warehouses.yaml', import.meta.url), 'utf8'),
  )
    .find((document) => document.getIn(['metadata', 'name']) === 'bayn')
    ?.toJSON()
  const images = Object.fromEntries(
    Object.keys(digests).map((member) => [
      `registry.ide-newton.ts.net/lab/${member}`,
      {
        Tag: `kargo-sha-${source}-run-${runId}`,
        Annotations: {
          'org.opencontainers.image.revision': source,
          'org.opencontainers.image.source': 'https://github.com/proompteng/lab',
          'ai.proompteng.github-actions-run-id': runId,
          'ai.proompteng.github-actions-build-conclusion': 'success',
        },
      },
    ]),
  )
  const collector = 'registry.ide-newton.ts.net/lab/bayn-broker-feed'
  const evaluate = (annotations: Record<string, string> = {}, tag = images[collector].Tag) =>
    runInNewContext(
      warehouse.spec.freightCreationCriteria.expression,
      {
        nil: null,
        imageFrom: (repo: string) =>
          repo === collector
            ? { Tag: tag, Annotations: { ...images[repo].Annotations, ...annotations } }
            : images[repo],
      },
      { timeout: 100 },
    )
  expect(evaluate()).toBe(true)
  const rejectedAnnotations: Record<string, string>[] = [
    { 'org.opencontainers.image.revision': '2'.repeat(40) },
    { 'org.opencontainers.image.source': 'https://github.com/other/publisher' },
    { 'ai.proompteng.github-actions-run-id': '123457' },
    { 'ai.proompteng.github-actions-build-conclusion': 'failure' },
  ]
  for (const annotations of rejectedAnnotations) {
    expect(evaluate(annotations)).toBe(false)
  }
  expect(evaluate({}, `kargo-sha-${source}-run-123457`)).toBe(false)
})
