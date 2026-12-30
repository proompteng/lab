import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { matchesPaths } from '../ci/affected-inputs'
import { baynProductApplicationSetSnapshot, evaluateProductApplicationSetChange } from './plan-publication'

const root = fileURLToPath(new URL('../../../../', import.meta.url))
const workflowFile = '.github/workflows/bayn-build-push.yml'
const workflowText = readFileSync(join(root, workflowFile), 'utf8')
const workflow = Bun.YAML.parse(workflowText)
const productApplicationSetFile = 'argocd/applicationsets/product.yaml'
const currentProductApplicationSet = readFileSync(join(root, productApplicationSetFile), 'utf8')
const api = 'repos/proompteng/lab/actions'

// Exact element removed from argocd/applicationsets/product.yaml between 28cfb806 and 3ae9b887 (PR #16944).
const historicalAgentsUltraElement = `              - name: agents-ultra
                path: argocd/applications/agents-ultra
                namespace: agents-ultra
                annotations:
                  argocd.argoproj.io/sync-wave: "6"
                renderWithLovely: false
                managedNamespaceMetadata:
                  labels:
                    # The standard lab runner mounts the node-local workspace cache.
                    pod-security.kubernetes.io/enforce: privileged
                    pod-security.kubernetes.io/audit: baseline
                    pod-security.kubernetes.io/warn: baseline
                automation: auto
                enabled: "true"
`

const productApplicationSetWithAgentsUltra = (() => {
  const anchor = '              - name: agents-ci\n'
  if (!currentProductApplicationSet.includes(anchor)) {
    throw new Error('Expected agents-ci anchor in argocd/applicationsets/product.yaml')
  }
  return currentProductApplicationSet.replace(anchor, `${historicalAgentsUltraElement}${anchor}`)
})()

const lockfile = (unrelatedVersion: string, baynIntegrity = 'bayn-client-integrity') =>
  JSON.stringify({
    lockfileVersion: 1,
    workspaces: {
      '': { name: 'root' },
      'services/bayn': { name: 'bayn', dependencies: { client: '1.0.0' } },
      'apps/froussard': { name: 'froussard', dependencies: { unrelated: unrelatedVersion } },
    },
    packages: {
      client: ['client@1.0.0', '', {}, baynIntegrity],
      unrelated: [`unrelated@${unrelatedVersion}`, '', {}, `unrelated-integrity-${unrelatedVersion}`],
    },
  })

test('phase-scoped concurrency cancels superseded pre-publish work without cancelling an active publisher', () => {
  expect(workflow.concurrency).toBeUndefined()
  const sha = 'a'.repeat(40)
  const expectedPhases = [
    ['changes', 'plan', true],
    ['validation', 'validation', true],
    ['broker-feed-validation', 'broker-feed-validation', true],
    ['image', 'image', true],
    ['research-image', 'research-image', true],
    ['broker-feed-image', 'broker-feed-image', true],
    ['publish-cohort', 'publish', false],
  ] as const
  for (const [jobName, phase, cancelInProgress] of expectedPhases) {
    const job = workflow.jobs[jobName]
    expect(job.concurrency?.['cancel-in-progress'], jobName).toBe(cancelInProgress)
    const group = String(job.concurrency?.group ?? '').replace(/^\$\{\{\s*|\s*\}\}$/g, '')
    const resolveGroup = (event_name: string, ref: string, expected_main_sha?: string) =>
      runInNewContext(group, {
        github: { workflow: 'bayn-build-push', ref, event_name, sha, run_id: 42 },
        inputs: { expected_main_sha },
        format: (template: string, ...values: unknown[]) =>
          template.replace(/\{(\d+)\}/g, (_, index: string) => String(values[Number(index)])),
      })
    expect(resolveGroup('push', 'refs/heads/main'), jobName).toBe(`bayn-build-push-${phase}-main`)
    expect(resolveGroup('workflow_dispatch', 'refs/heads/main', sha), jobName).toBe(`bayn-build-push-${phase}-main`)
    expect(resolveGroup('workflow_dispatch', 'refs/heads/main', 'wrong'), jobName).toBe('bayn-build-push-rejected-42')
    expect(resolveGroup('workflow_dispatch', 'refs/heads/feature', sha), jobName).toBe('bayn-build-push-rejected-42')
  }
  expect(workflow.jobs.changes['runs-on']).toBe('arc-amd64')
})

test('one image decision starts applicable validations and all platform preparations in parallel', () => {
  for (const job of ['validation', 'image', 'research-image', 'broker-feed-image']) {
    const selected = workflow.jobs[job]
    expect([selected.needs].flat()).toEqual(['changes'])
    expect(selected.if).toBe("needs.changes.outputs.image == 'true'")
  }
  expect(workflow.jobs.validation.with).toEqual({ base_sha: '${{ needs.changes.outputs.base_sha }}' })
  expect([workflow.jobs['broker-feed-validation'].needs].flat()).toEqual(['changes'])
  expect(workflow.jobs['broker-feed-validation'].if).toBe(
    "needs.changes.outputs.image == 'true' && needs.changes.outputs.broker_feed == 'true'",
  )
})

const runHistory = (id: number, sha: string, conclusion = 'success') => ({
  id,
  head_sha: sha,
  head_branch: 'main',
  event: 'push',
  conclusion,
  run_attempt: 2,
})

const withRepository = (testCase: (fixture: ReturnType<typeof fixtureAt>) => void) => {
  const directory = mkdtempSync(join(tmpdir(), 'bayn-publication-plan-'))
  try {
    testCase(fixtureAt(directory))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const fixtureAt = (directory: string) => {
  const checkout = join(directory, 'checkout')
  mkdirSync(checkout)
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: checkout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git('init', '--initial-branch=main')
  const write = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
  const commit = (files: Record<string, string | null>) => {
    for (const [path, content] of Object.entries(files)) {
      const target = join(checkout, path)
      if (content === null) rmSync(target, { force: true })
      else write(target, content)
    }
    git('add', '-A')
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.hooksPath=/dev/null',
      'commit',
      '-m',
      'Bayn publication fixture',
    )
    return git('rev-parse', 'HEAD')
  }
  const initial = commit({
    [workflowFile]: workflowText,
    'services/bayn/src/runtime.ts': 'old runtime',
    'bun.lock': lockfile('1.0.0'),
  })
  const responses = join(directory, 'responses')
  writeFileSync(
    join(directory, 'gh'),
    '#!/bin/bash\nset -eu\n[[ "$#" == 4 && "$1" == api && "$3" == --jq ]]\njq -c "$4" "$RESPONSES/$2"\n',
    {
      mode: 0o755,
    },
  )
  const writeResponse = (endpoint: string, value: unknown) =>
    write(join(responses, api, endpoint), JSON.stringify(value))
  const history = (runs: ReturnType<typeof runHistory>[]) =>
    writeResponse('workflows/bayn-build-push.yml/runs?branch=main&status=success&per_page=100&page=1', {
      workflow_runs: runs,
    })
  const publisher = (id: number, sha: string, conclusion: string) =>
    writeResponse(`runs/${id}/attempts/2/jobs?per_page=100`, {
      jobs: [{ name: 'publish-cohort', status: 'completed', conclusion, head_sha: sha }],
    })
  const plan = (event = 'push') => {
    const step = workflow.jobs.changes.steps.find((item: { id?: string }) => item.id === 'plan')
    expect(workflow.jobs.changes.outputs.image).toBe('${{ steps.plan.outputs.image }}')
    expect(workflow.jobs.changes.outputs.base_sha).toBe('${{ steps.plan.outputs.base_sha }}')
    expect(workflow.jobs.changes.outputs.broker_feed).toBe('${{ steps.plan.outputs.broker_feed }}')
    expect(step.run).toBe('bun run packages/scripts/src/bayn/plan-publication.ts')
    const output = join(directory, 'output')
    writeFileSync(output, '')
    const result = Bun.spawnSync([process.execPath, 'run', join(root, step.run.split(' ').at(-1))], {
      cwd: checkout,
      env: {
        ...process.env,
        PATH: `${directory}:${process.env.PATH ?? ''}`,
        RESPONSES: responses,
        GITHUB_REPOSITORY: 'proompteng/lab',
        GITHUB_EVENT_NAME: event,
        GITHUB_SHA: git('rev-parse', 'HEAD'),
        GITHUB_OUTPUT: output,
      },
    })
    const raw = readFileSync(output, 'utf8')
    const fields = Object.fromEntries(
      raw
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const split = line.indexOf('=')
          return [line.slice(0, split), line.slice(split + 1)]
        }),
    )
    return {
      status: result.exitCode,
      output: raw,
      image: fields.image,
      baseSha: fields.base_sha,
      brokerFeed: fields.broker_feed,
      stderr: result.stderr.toString(),
    }
  }
  return { initial, commit, history, publisher, plan, git }
}

test('a change to the Avro schema compiled into Bayn publishes the runtime cohort', () => {
  withRepository(({ initial, commit, history, publisher, plan }) => {
    commit({
      'services/dorvud/technical-analysis/src/main/resources/schemas/ta-signals.avsc': 'changed producer schema',
    })
    history([runHistory(1, initial)])
    publisher(1, initial, 'success')
    expect(plan()).toMatchObject({ status: 0, image: 'true', baseSha: initial, brokerFeed: 'false' })
  })
}, 15_000)

test('a lockfile-only successor builds unreleased runtime changes even after a successful no-op run', () => {
  withRepository(({ initial, commit, history, publisher, plan, git }) => {
    const release = commit({ 'services/bayn/src/runtime.ts': 'new runtime' })
    const skipped = commit({ 'bun.lock': lockfile('2.0.0') })
    const latest = commit({ 'bun.lock': lockfile('3.0.0') })
    expect(git('diff', '--name-only', skipped, latest)).toBe('bun.lock')
    history([runHistory(3, skipped), runHistory(2, release, 'cancelled'), runHistory(1, initial)])
    publisher(3, skipped, 'skipped')
    publisher(1, initial, 'success')
    expect(plan()).toMatchObject({ status: 0, image: 'true', baseSha: initial, brokerFeed: 'false' })

    history([runHistory(4, latest), runHistory(3, skipped), runHistory(1, initial)])
    publisher(4, latest, 'success')
    commit({ 'bun.lock': lockfile('4.0.0') })
    expect(plan()).toMatchObject({ status: 0, image: 'false', baseSha: '', brokerFeed: 'false' })
    git('checkout', '--detach', release)
    expect(plan()).toMatchObject({ status: 0, image: 'false', baseSha: '', brokerFeed: 'false' })
  })
}, 15_000)

test('a lockfile-only push publishes if a Bayn dependency resolution changed', () => {
  withRepository(({ initial, commit, history, publisher, plan }) => {
    commit({ 'bun.lock': lockfile('1.0.0', 'changed-bayn-client-integrity') })
    history([runHistory(1, initial)])
    publisher(1, initial, 'success')
    expect(plan()).toMatchObject({ status: 0, image: 'true', baseSha: initial, brokerFeed: 'false' })
  })
}, 15_000)

test('offline research and docs do not publish when there are no unreleased image inputs', () => {
  withRepository(({ initial, commit, history, publisher, plan }) => {
    commit({
      'services/bayn/tools/research/etf/research-10yr-pure-etf-dual-horizon.ts': 'offline study',
      'services/bayn/tools/README.md': 'operating guide',
    })
    commit({ 'apps/froussard/package.json': '{"name":"froussard"}' })
    history([runHistory(1, initial)])
    publisher(1, initial, 'success')
    expect(plan()).toMatchObject({ status: 0, image: 'false', baseSha: '', brokerFeed: 'false' })
  })
}, 15_000)

test('experiment evidence does not publish a cohort or hide unreleased research commands', () => {
  withRepository(({ initial, commit, history, publisher, plan }) => {
    commit({
      'services/bayn/research/experiments/ledger.jsonl': '{}\n',
      'services/bayn/research/experiments/studies/alpha77/evidence-index.json': '{}\n',
    })
    history([runHistory(1, initial)])
    publisher(1, initial, 'success')
    expect(plan()).toMatchObject({ status: 0, image: 'false', baseSha: '', brokerFeed: 'false' })

    commit({ 'services/bayn/gepa/native.py': 'new packaged command' })
    commit({ 'services/bayn/research/experiments/studies/alpha77/ontology-delta.json': '{}\n' })
    expect(plan()).toMatchObject({ status: 0, image: 'true', baseSha: initial, brokerFeed: 'false' })
  })
}, 15_000)

test('non-shipped Python research, Colab, and standalone ontology tools do not publish while jaggedness.json still does', () => {
  const nonShippedPaths = [
    'services/bayn/research/src/bayn_research/experiments/ontology_bridge.py',
    'services/bayn/research/src/bayn_research/playground/context.py',
    'services/bayn/research/src/bayn_research/harness/seed.jsonl',
    'services/bayn/research/tests/test_ontology_bridge.py',
    'services/bayn/research/pyproject.toml',
    'services/bayn/research/uv.lock',
    'services/bayn/colab/sweep_cpcv_gpu.py',
    'services/bayn/tools/ontology/auto-ontology-knowledge.ts',
    'services/bayn/tools/ontology/sync-auto-ontology.ts',
  ]
  for (const path of nonShippedPaths) expect(matchesPaths(path, workflow.on.push.paths), path).toBe(false)
  expect(matchesPaths('services/bayn/research/src/bayn_research/jev/jaggedness.json', workflow.on.push.paths)).toBe(
    true,
  )

  withRepository(({ initial, commit, history, publisher, plan }) => {
    commit({
      'docs/bayn/ontology/README.md': 'updated ontology docs\n',
      'services/bayn/research/src/bayn_research/experiments/ontology_bridge.py':
        'def build_research_context_digest(): return {}\n',
      'services/bayn/research/tests/test_ontology_bridge.py': 'def test_ok(): pass\n',
      'services/bayn/tools/ontology/auto-ontology-knowledge.ts': 'export const ok = true\n',
      'services/bayn/colab/sweep_cpcv_gpu.py': '# colab harness\n',
    })
    history([runHistory(1, initial)])
    publisher(1, initial, 'success')
    expect(plan()).toMatchObject({ status: 0, image: 'false', baseSha: '', brokerFeed: 'false' })

    // A typecheck-imported JSON under services/bayn/research still triggers publication.
    commit({ 'services/bayn/research/src/bayn_research/jev/jaggedness.json': '{}\n' })
    expect(plan()).toMatchObject({ status: 0, image: 'true', baseSha: initial, brokerFeed: 'false' })
  })
}, 15_000)

test('missing history builds conservatively, but a failed history request is not an empty history', () => {
  withRepository(({ history, plan }) => {
    expect(plan()).toMatchObject({ status: 1, output: '' })
    expect(plan('workflow_dispatch')).toMatchObject({ status: 0, image: 'true', baseSha: '', brokerFeed: 'true' })
    history([])
    expect(plan()).toMatchObject({ status: 0, image: 'true', baseSha: '', brokerFeed: 'true' })
  })
}, 15_000)

test('scopes broker-feed validation to Dorvud and broker-feed build inputs while passing verified base_sha', () => {
  withRepository(({ initial, commit, history, publisher, plan }) => {
    history([runHistory(1, initial)])
    publisher(1, initial, 'success')
    commit({
      'services/bayn/tools/multi-account-daily-sleeves/restate-daily-sleeves-server.ts': 'renamed service\n',
      'argocd/applications/bayn/daily-scorecard-worker.yaml': 'kind: RestateDeployment\n',
    })
    expect(plan()).toMatchObject({ status: 0, image: 'true', baseSha: initial, brokerFeed: 'false' })

    commit({ 'services/dorvud/websockets/src/main/kotlin/Feed.kt': 'class Feed\n' })
    expect(plan()).toMatchObject({ status: 0, image: 'true', baseSha: initial, brokerFeed: 'true' })
  })
}, 15_000)

test('product.yaml retains the push wake-up trigger while skipping historical agents-ultra-only removal', () => {
  expect(workflow.on.push.paths).toContain(productApplicationSetFile)
  withRepository(({ commit, history, publisher, plan, git }) => {
    const published = commit({
      [productApplicationSetFile]: productApplicationSetWithAgentsUltra,
      'argocd/applications/agents-ultra/kustomization.yaml': 'apiVersion: kustomize.config.k8s.io/v1beta1\n',
    })
    history([runHistory(10, published)])
    publisher(10, published, 'success')

    const retired = commit({
      [productApplicationSetFile]: currentProductApplicationSet,
      'argocd/applications/agents-ultra/kustomization.yaml': null,
      'packages/scripts/src/shared/__tests__/enabled-apps.test.ts': 'updated test',
    })
    expect(git('diff', '--name-only', published, retired).split('\n')).toContain(productApplicationSetFile)
    expect(plan()).toMatchObject({ status: 0, image: 'false', baseSha: '', brokerFeed: 'false' })
    // Explicit recovery still publishes even when only an unrelated ApplicationSet element changed.
    expect(plan('workflow_dispatch')).toMatchObject({ status: 0, image: 'true', baseSha: '', brokerFeed: 'true' })
  })
}, 15_000)

const mutateUnique = (source: string, target: string, replacement: string) => {
  if (source.split(target).length !== 2) throw new Error(`Expected exactly one mutation target: ${target}`)
  return source.replace(target, replacement)
}

const baynRelevantProductCases: Array<[string, string | null]> = [
  [
    'Bayn annotation mutation',
    mutateUnique(
      currentProductApplicationSet,
      '                  kargo.akuity.io/authorized-stage: bayn-release:bayn\n                  argocd.argoproj.io/sync-wave: "7"\n',
      '                  kargo.akuity.io/authorized-stage: bayn-release:bayn\n                  argocd.argoproj.io/sync-wave: "8"\n',
    ),
  ],
  [
    'Bayn namespace sibling (bayn-valkey) mutation',
    mutateUnique(
      currentProductApplicationSet,
      '              - name: bayn-valkey\n                path: argocd/applications/bayn-valkey\n                namespace: bayn\n                renderWithLovely: false\n                annotations:\n                  argocd.argoproj.io/sync-wave: "6"\n',
      '              - name: bayn-valkey\n                path: argocd/applications/bayn-valkey\n                namespace: bayn\n                renderWithLovely: false\n                annotations:\n                  argocd.argoproj.io/sync-wave: "5"\n',
    ),
  ],
  [
    'Bayn retry sync options mutation',
    mutateUnique(
      currentProductApplicationSet,
      '\n                  - RespectIgnoreDifferences=true',
      '\n                  - RespectIgnoreDifferences=true\n                  - ApplyOutOfSyncOnly=true',
    ),
  ],
  [
    'Bayn managedNamespaceMetadata mutation',
    mutateUnique(
      currentProductApplicationSet,
      '                    pod-security.kubernetes.io/warn: restricted\n                automation: auto\n                enabled: "true"\n              - name: torghut-options',
      '                    pod-security.kubernetes.io/warn: baseline\n                automation: auto\n                enabled: "true"\n              - name: torghut-options',
    ),
  ],
  [
    'Bayn targetRevision mutation',
    mutateUnique(currentProductApplicationSet, 'targetRevision: kargo/bayn', 'targetRevision: main'),
  ],
  [
    'Bayn disabled mutation',
    mutateUnique(
      currentProductApplicationSet,
      '                automation: auto\n                enabled: "true"\n              - name: torghut-options',
      '                automation: auto\n                enabled: "false"\n              - name: torghut-options',
    ),
  ],
  [
    'shared cluster generator mutation',
    mutateUnique(
      currentProductApplicationSet,
      'destinationServer: https://kubernetes.default.svc',
      'destinationServer: https://kubernetes.default.svc.cluster.local',
    ),
  ],
  [
    'shared selector mutation',
    mutateUnique(currentProductApplicationSet, 'values: ["false", "False", "0"]', 'values: ["false", "0"]'),
  ],
  [
    'shared template mutation',
    mutateUnique(
      currentProductApplicationSet,
      '\n          - RespectIgnoreDifferences=true',
      '\n          - RespectIgnoreDifferences=false',
    ),
  ],
  ['shared templatePatch mutation', mutateUnique(currentProductApplicationSet, 'maxDuration: 3m', 'maxDuration: 5m')],
  [
    'shared preservedFields mutation',
    mutateUnique(
      currentProductApplicationSet,
      '- storage.proompteng.ai/ceph-remount-owner',
      '- storage.proompteng.ai/ceph-remount-owner\n      - example.proompteng.ai/extra',
    ),
  ],
  [
    'unrelated row with cross-row anchor',
    mutateUnique(
      currentProductApplicationSet,
      '              - name: agents-ci\n                path: argocd/applications/agents-ci\n                namespace: agents-ci\n                annotations:\n                  argocd.argoproj.io/sync-wave: "6"\n',
      '              - name: agents-ci\n                path: argocd/applications/agents-ci\n                namespace: agents-ci\n                annotations: &shared_ann\n                  argocd.argoproj.io/sync-wave: "6"\n',
    ),
  ],
  [
    'unrelated row with unknown key',
    mutateUnique(
      currentProductApplicationSet,
      '              - name: agents-ci\n                path: argocd/applications/agents-ci\n',
      '              - name: agents-ci\n                path: argocd/applications/agents-ci\n                suffix: "-shadow"\n',
    ),
  ],
  ['deleted product.yaml snapshot', null],
  ['malformed YAML snapshot', 'kind: [unclosed'],
  ['multi-document ambiguous snapshot', `${currentProductApplicationSet}\n---\napiVersion: v1\nkind: ConfigMap\n`],
]

test.each(baynRelevantProductCases)(
  'product.yaml publishes on %s',
  (label, mutated) => {
    withRepository(({ commit, history, publisher, plan }) => {
      const published = commit({ [productApplicationSetFile]: currentProductApplicationSet })
      history([runHistory(10, published)])
      publisher(10, published, 'success')
      commit({ [productApplicationSetFile]: mutated })
      expect(plan(), label).toMatchObject({ status: 0, image: 'true' })
    })
  },
  15_000,
)

test('product.yaml publishes on quoted-vs-plain YAML boolean key in Bayn retained bytes', () => {
  withRepository(({ commit, history, publisher, plan }) => {
    const stageLine = '                  kargo.akuity.io/authorized-stage: bayn-release:bayn\n'
    const published = commit({
      [productApplicationSetFile]: mutateUnique(
        currentProductApplicationSet,
        stageLine,
        `${stageLine}                  diagnostic.proompteng.ai/enabled: "on"\n`,
      ),
    })
    history([runHistory(10, published)])
    publisher(10, published, 'success')
    commit({
      [productApplicationSetFile]: mutateUnique(
        currentProductApplicationSet,
        stageLine,
        `${stageLine}                  diagnostic.proompteng.ai/enabled: on\n`,
      ),
    })
    expect(plan()).toMatchObject({ status: 0, image: 'true', baseSha: published, brokerFeed: 'false' })
  })
}, 15_000)

test('product.yaml publishes conservatively when base snapshot is missing', () => {
  withRepository(({ initial, commit, history, publisher, plan }) => {
    history([runHistory(1, initial)])
    publisher(1, initial, 'success')
    commit({ [productApplicationSetFile]: currentProductApplicationSet })
    expect(plan()).toMatchObject({ status: 0, image: 'true', baseSha: '', brokerFeed: 'true' })
  })
}, 15_000)

test('unrelated product.yaml change coalesced with a true Bayn input still publishes from the last verified cohort', () => {
  withRepository(({ commit, history, publisher, plan, git }) => {
    const published = commit({ [productApplicationSetFile]: productApplicationSetWithAgentsUltra })
    const runtimeChange = commit({ 'services/bayn/src/runtime.ts': 'new runtime' })
    const skippedUnrelated = commit({ 'bun.lock': lockfile('2.0.0') })
    const appsetOnly = commit({ [productApplicationSetFile]: currentProductApplicationSet })
    expect(git('diff', '--name-only', skippedUnrelated, appsetOnly)).toBe(productApplicationSetFile)

    history([runHistory(3, skippedUnrelated), runHistory(2, runtimeChange, 'cancelled'), runHistory(1, published)])
    publisher(3, skippedUnrelated, 'skipped')
    publisher(1, published, 'success')
    expect(plan()).toMatchObject({ status: 0, image: 'true', baseSha: published, brokerFeed: 'false' })

    // Once that coalesced revision publishes, a subsequent unrelated edit skips and a stale head stays skipped.
    history([runHistory(4, appsetOnly), runHistory(3, skippedUnrelated), runHistory(1, published)])
    publisher(4, appsetOnly, 'success')
    const anotherUnrelated = commit({
      [productApplicationSetFile]: currentProductApplicationSet.replace(
        '              - name: agents-ci\n                path: argocd/applications/agents-ci\n                namespace: agents-ci\n                annotations:\n                  argocd.argoproj.io/sync-wave: "6"\n                automation: auto\n                enabled: "true"\n',
        '',
      ),
    })
    expect(git('diff', '--name-only', appsetOnly, anotherUnrelated)).toBe(productApplicationSetFile)
    expect(plan()).toMatchObject({ status: 0, image: 'false', baseSha: '', brokerFeed: 'false' })
    git('checkout', '--detach', runtimeChange)
    expect(plan()).toMatchObject({ status: 0, image: 'false', baseSha: '', brokerFeed: 'false' })
  })
}, 15_000)

test('coalesced Bayn manifest, Bayn dependency, or earlier Bayn product.yaml mutations still publish alongside unrelated product.yaml edits', () => {
  // Same-commit non-ApplicationSet Bayn manifest + unrelated product.yaml edit.
  withRepository(({ commit, history, publisher, plan }) => {
    const published = commit({ [productApplicationSetFile]: productApplicationSetWithAgentsUltra })
    history([runHistory(1, published)])
    publisher(1, published, 'success')
    commit({
      [productApplicationSetFile]: currentProductApplicationSet,
      'argocd/applications/bayn/configmap.yaml': 'apiVersion: v1\nkind: ConfigMap\n',
    })
    expect(plan()).toMatchObject({ status: 0, image: 'true', baseSha: published, brokerFeed: 'false' })
  })

  // Same-commit Bayn lockfile dependency change + unrelated product.yaml edit.
  withRepository(({ commit, history, publisher, plan }) => {
    const published = commit({ [productApplicationSetFile]: productApplicationSetWithAgentsUltra })
    history([runHistory(1, published)])
    publisher(1, published, 'success')
    commit({
      [productApplicationSetFile]: currentProductApplicationSet,
      'bun.lock': lockfile('1.0.0', 'changed-bayn-client-integrity'),
    })
    expect(plan()).toMatchObject({ status: 0, image: 'true', baseSha: published, brokerFeed: 'false' })
  })

  // Unreleased Bayn mutation in product.yaml followed by an unrelated product.yaml edit.
  withRepository(({ commit, history, publisher, plan }) => {
    const published = commit({ [productApplicationSetFile]: productApplicationSetWithAgentsUltra })
    const baynEdit = commit({
      [productApplicationSetFile]: mutateUnique(
        productApplicationSetWithAgentsUltra,
        '                  kargo.akuity.io/authorized-stage: bayn-release:bayn\n                  argocd.argoproj.io/sync-wave: "7"\n',
        '                  kargo.akuity.io/authorized-stage: bayn-release:bayn\n                  argocd.argoproj.io/sync-wave: "8"\n',
      ),
    })
    const laterUnrelated = commit({
      [productApplicationSetFile]: mutateUnique(
        currentProductApplicationSet,
        '                  kargo.akuity.io/authorized-stage: bayn-release:bayn\n                  argocd.argoproj.io/sync-wave: "7"\n',
        '                  kargo.akuity.io/authorized-stage: bayn-release:bayn\n                  argocd.argoproj.io/sync-wave: "8"\n',
      ),
    })
    expect(baynEdit).not.toBe(laterUnrelated)
    history([runHistory(2, baynEdit, 'cancelled'), runHistory(1, published)])
    publisher(1, published, 'success')
    expect(plan()).toMatchObject({ status: 0, image: 'true', baseSha: published, brokerFeed: 'false' })
  })
}, 15_000)

test('Bayn product.yaml raw-byte projection skips unrelated ordinary rows, preserves exact bytes, and declines unknown shapes', () => {
  const projectedCurrent = baynProductApplicationSetSnapshot(currentProductApplicationSet)
  expect(projectedCurrent).toBeDefined()
  expect(projectedCurrent).toContain('              - name: bayn\n')
  expect(projectedCurrent).toContain('              - name: bayn-valkey\n')
  expect(projectedCurrent).not.toContain('              - name: agents-ci\n')
  expect(projectedCurrent).toContain('  templatePatch: |\n')

  // Historical 28cfb806 -> 3ae9b887 agents-ultra removal leaves retained bytes identical.
  expect(evaluateProductApplicationSetChange(productApplicationSetWithAgentsUltra, currentProductApplicationSet)).toBe(
    'unchanged',
  )

  // Editing an unrelated ordinary application row (including an indented internal comment) skips.
  const unrelatedOrdinaryEdit = mutateUnique(
    currentProductApplicationSet,
    '              - name: agents-ci\n                path: argocd/applications/agents-ci\n                namespace: agents-ci\n                annotations:\n                  argocd.argoproj.io/sync-wave: "6"\n',
    '              - name: agents-ci\n                path: argocd/applications/agents-ci\n                namespace: agents-ci\n                annotations:\n                  # unrelated app note\n                  argocd.argoproj.io/sync-wave: "5"\n',
  )
  expect(evaluateProductApplicationSetChange(currentProductApplicationSet, unrelatedOrdinaryEdit)).toBe('unchanged')

  // Editing another row targeting namespace: bayn or editing the shared header is preserved as a change.
  const baynValkeyEdit = mutateUnique(
    currentProductApplicationSet,
    '              - name: bayn-valkey\n                path: argocd/applications/bayn-valkey\n                namespace: bayn\n                renderWithLovely: false\n                annotations:\n                  argocd.argoproj.io/sync-wave: "6"\n',
    '              - name: bayn-valkey\n                path: argocd/applications/bayn-valkey\n                namespace: bayn\n                renderWithLovely: false\n                annotations:\n                  argocd.argoproj.io/sync-wave: "5"\n',
  )
  expect(evaluateProductApplicationSetChange(currentProductApplicationSet, baynValkeyEdit)).toBe('changed')

  const headerCommentEdit = currentProductApplicationSet.replace(
    'apiVersion: argoproj.io/v1alpha1',
    '# shared header comment\napiVersion: argoproj.io/v1alpha1',
  )
  expect(evaluateProductApplicationSetChange(currentProductApplicationSet, headerCommentEdit)).toBe('changed')

  // Renaming Bayn while retaining its path still counts as a Bayn change.
  const renamedBayn = currentProductApplicationSet.replace(
    '              - name: bayn\n                path: argocd/applications/bayn\n',
    '              - name: bayn-v2\n                path: argocd/applications/bayn\n',
  )
  expect(evaluateProductApplicationSetChange(currentProductApplicationSet, renamedBayn)).toBe('changed')

  // Retained raw bytes preserve the actual quoted-vs-plain `on` counterexample and other YAML 1.1 dialect distinctions.
  const baynAuthorizedStageLine = '                  kargo.akuity.io/authorized-stage: bayn-release:bayn\n'
  const baynQuotedDiagnosticOn = mutateUnique(
    currentProductApplicationSet,
    baynAuthorizedStageLine,
    `${baynAuthorizedStageLine}                  diagnostic.proompteng.ai/enabled: "on"\n`,
  )
  const baynQuotedDiagnosticOnWithAgentsUltra = mutateUnique(
    productApplicationSetWithAgentsUltra,
    baynAuthorizedStageLine,
    `${baynAuthorizedStageLine}                  diagnostic.proompteng.ai/enabled: "on"\n`,
  )
  const baynUnquotedDiagnosticOn = mutateUnique(
    currentProductApplicationSet,
    baynAuthorizedStageLine,
    `${baynAuthorizedStageLine}                  diagnostic.proompteng.ai/enabled: on\n`,
  )
  const baynFlowQuotedDiagnosticOn = mutateUnique(
    currentProductApplicationSet,
    '                annotations:\n                  kargo.akuity.io/authorized-stage: bayn-release:bayn\n                  argocd.argoproj.io/sync-wave: "7"\n                  argocd.argoproj.io/compare-options: ServerSideDiff=true,IncludeMutationWebhook=true\n',
    '                annotations: { kargo.akuity.io/authorized-stage: bayn-release:bayn, diagnostic.proompteng.ai/enabled: "on" }\n',
  )
  const baynFlowUnquotedDiagnosticOn = mutateUnique(
    currentProductApplicationSet,
    '                annotations:\n                  kargo.akuity.io/authorized-stage: bayn-release:bayn\n                  argocd.argoproj.io/sync-wave: "7"\n                  argocd.argoproj.io/compare-options: ServerSideDiff=true,IncludeMutationWebhook=true\n',
    '                annotations: { kargo.akuity.io/authorized-stage: bayn-release:bayn, diagnostic.proompteng.ai/enabled: on }\n',
  )
  const baynQuotedOctal = mutateUnique(
    currentProductApplicationSet,
    baynAuthorizedStageLine,
    `${baynAuthorizedStageLine}                  diagnostic.proompteng.ai/code: "010"\n`,
  )
  const baynUnquotedOctal = mutateUnique(
    currentProductApplicationSet,
    baynAuthorizedStageLine,
    `${baynAuthorizedStageLine}                  diagnostic.proompteng.ai/code: 010\n`,
  )
  const baynQuotedTimestamp = mutateUnique(
    currentProductApplicationSet,
    baynAuthorizedStageLine,
    `${baynAuthorizedStageLine}                  diagnostic.proompteng.ai/date: "2026-12-07"\n`,
  )
  const baynUnquotedTimestamp = mutateUnique(
    currentProductApplicationSet,
    baynAuthorizedStageLine,
    `${baynAuthorizedStageLine}                  diagnostic.proompteng.ai/date: 2026-12-07\n`,
  )
  const baynQuotedTrue = mutateUnique(
    currentProductApplicationSet,
    baynAuthorizedStageLine,
    `${baynAuthorizedStageLine}                  diagnostic.proompteng.ai/enabled: "true"\n`,
  )
  const baynExplicitBoolTag = mutateUnique(
    currentProductApplicationSet,
    baynAuthorizedStageLine,
    `${baynAuthorizedStageLine}                  diagnostic.proompteng.ai/enabled: !!bool "true"\n`,
  )
  const baynQuotedBigIntKey = mutateUnique(
    currentProductApplicationSet,
    baynAuthorizedStageLine,
    `${baynAuthorizedStageLine}                  "9007199254740992": "qa"\n`,
  )
  const baynBareBigIntKey = mutateUnique(
    currentProductApplicationSet,
    baynAuthorizedStageLine,
    `${baynAuthorizedStageLine}                  9007199254740993: "qa"\n`,
  )

  const quotedSnapshot = baynProductApplicationSetSnapshot(baynQuotedDiagnosticOn)
  const plainSnapshot = baynProductApplicationSetSnapshot(baynUnquotedDiagnosticOn)
  expect(quotedSnapshot).toContain('                  diagnostic.proompteng.ai/enabled: "on"\n')
  expect(plainSnapshot).toContain('                  diagnostic.proompteng.ai/enabled: on\n')
  expect(baynProductApplicationSetSnapshot(baynQuotedBigIntKey)).toContain(
    '                  "9007199254740992": "qa"\n',
  )
  expect(baynProductApplicationSetSnapshot(baynBareBigIntKey)).toContain('                  9007199254740993: "qa"\n')
  expect(evaluateProductApplicationSetChange(baynQuotedDiagnosticOnWithAgentsUltra, baynQuotedDiagnosticOn)).toBe(
    'unchanged',
  )
  expect(evaluateProductApplicationSetChange(baynQuotedDiagnosticOn, baynUnquotedDiagnosticOn)).toBe('changed')
  expect(evaluateProductApplicationSetChange(baynUnquotedDiagnosticOn, baynQuotedDiagnosticOn)).toBe('changed')
  expect(evaluateProductApplicationSetChange(baynQuotedBigIntKey, baynBareBigIntKey)).toBe('changed')
  expect(evaluateProductApplicationSetChange(baynBareBigIntKey, baynQuotedBigIntKey)).toBe('changed')
  expect(evaluateProductApplicationSetChange(baynFlowQuotedDiagnosticOn, baynFlowUnquotedDiagnosticOn)).toBe('changed')
  expect(evaluateProductApplicationSetChange(baynQuotedOctal, baynUnquotedOctal)).toBe('changed')
  expect(evaluateProductApplicationSetChange(baynQuotedTimestamp, baynUnquotedTimestamp)).toBe('changed')
  expect(evaluateProductApplicationSetChange(baynQuotedTrue, baynExplicitBoolTag)).toBe('changed')

  // Cross-row aliases, anchors in dropped rows, unknown shapes, and ambiguous layouts decline proof (indeterminate).
  const crossRowAliasBase = `apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: product
spec:
  generators:
    - matrix:
        generators:
          - list:
              elements:
                - cluster: in-cluster
                  suffix: ""
          - list:
              elements:
                - name: other
                  path: argocd/applications/other
                  annotations: &shared_ann
                    argocd.argoproj.io/sync-wave: "7"
                - name: bayn
                  path: argocd/applications/bayn
                  annotations:
                    <<: *shared_ann
`
  const crossRowAliasChanged = crossRowAliasBase.replace('sync-wave: "7"', 'sync-wave: "8"')
  expect(evaluateProductApplicationSetChange(crossRowAliasBase, crossRowAliasChanged)).toBe('indeterminate')

  const productElementsAliased = `${currentProductApplicationSet}\n# *product_elements\n`
  const anchorInUnrelatedRow = mutateUnique(
    currentProductApplicationSet,
    '              - name: agents-ci\n                path: argocd/applications/agents-ci\n                namespace: agents-ci\n                annotations:\n                  argocd.argoproj.io/sync-wave: "6"\n',
    '              - name: agents-ci\n                path: argocd/applications/agents-ci\n                namespace: agents-ci\n                annotations: &agents_ci_ann\n                  argocd.argoproj.io/sync-wave: "6"\n',
  )
  const flowMapInUnrelatedRow = mutateUnique(
    currentProductApplicationSet,
    '              - name: agents-ci\n                path: argocd/applications/agents-ci\n                namespace: agents-ci\n                annotations:\n                  argocd.argoproj.io/sync-wave: "6"\n',
    '              - name: agents-ci\n                path: argocd/applications/agents-ci\n                namespace: agents-ci\n                annotations: { argocd.argoproj.io/sync-wave: "6" }\n',
  )
  const tagInUnrelatedRow = mutateUnique(
    currentProductApplicationSet,
    '              - name: agents-ci\n                path: argocd/applications/agents-ci\n                namespace: agents-ci\n                annotations:\n                  argocd.argoproj.io/sync-wave: "6"\n',
    '              - name: agents-ci\n                path: argocd/applications/agents-ci\n                namespace: agents-ci\n                annotations:\n                  argocd.argoproj.io/sync-wave: !!str "6"\n',
  )
  const duplicateKeyInUnrelatedRow = mutateUnique(
    currentProductApplicationSet,
    '              - name: agents-ci\n                path: argocd/applications/agents-ci\n',
    '              - name: agents-ci\n                path: argocd/applications/agents-ci\n                path: argocd/applications/other\n',
  )
  const unknownKeyInUnrelatedRow = mutateUnique(
    currentProductApplicationSet,
    '              - name: agents-ci\n                path: argocd/applications/agents-ci\n',
    '              - name: agents-ci\n                path: argocd/applications/agents-ci\n                suffix: "-shadow"\n',
  )
  const reorderedRowStart = mutateUnique(
    currentProductApplicationSet,
    '              - name: agents-ci\n                path: argocd/applications/agents-ci\n',
    '              - path: argocd/applications/agents-ci\n                name: agents-ci\n',
  )
  const interRowComment = mutateUnique(
    currentProductApplicationSet,
    '              - name: agents-ci\n',
    '              # between rows\n              - name: agents-ci\n',
  )
  const blankLineInList = mutateUnique(
    currentProductApplicationSet,
    '              - name: agents-ci\n',
    '\n              - name: agents-ci\n',
  )
  const duplicateBaynByPath = currentProductApplicationSet.replace(
    '              - name: agents-ci\n                path: argocd/applications/agents-ci\n',
    '              - name: bayn-shadow\n                path: ./argocd/applications/bayn/\n',
  )
  const duplicateBaynByStage = currentProductApplicationSet.replace(
    '              - name: agents-ci\n                path: argocd/applications/agents-ci\n                namespace: agents-ci\n                annotations:\n                  argocd.argoproj.io/sync-wave: "6"\n',
    '              - name: agents-ci\n                path: argocd/applications/agents-ci\n                namespace: agents-ci\n                annotations:\n                  kargo.akuity.io/authorized-stage: bayn-release:bayn\n',
  )
  const missingBayn = currentProductApplicationSet.replace(
    /              - name: bayn\n[\s\S]*?(?=              - name: torghut-options\n)/,
    '',
  )
  const malformedAppElement = currentProductApplicationSet.replace(
    '              - name: agents-ci\n                path: argocd/applications/agents-ci\n',
    '              - name: agents-ci\n',
  )
  const unsupportedGenerator = `apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: product
spec:
  generators:
    - merge:
        mergeKeys: [name]
        generators:
          - list:
              elements:
                - name: bayn
                  path: argocd/applications/bayn
`
  const elementsYamlGenerator = `apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: product
spec:
  generators:
    - list:
        elementsYaml: |
          - name: bayn
            path: argocd/applications/bayn
`
  const twoTopLevelGenerators = mutateUnique(
    currentProductApplicationSet,
    '  template:\n',
    '    - list:\n        elements:\n          - cluster: extra\n  template:\n',
  )
  const yamlDirective = `%YAML 1.1\n${currentProductApplicationSet}`
  const yaml11LineBreak = mutateUnique(
    currentProductApplicationSet,
    '                enabled: "true"\n              - name: agents-ci\n',
    '                enabled: "true"\u2028              - name: agents-ci\n',
  )

  expect(evaluateProductApplicationSetChange(undefined, currentProductApplicationSet)).toBe('indeterminate')
  expect(evaluateProductApplicationSetChange(currentProductApplicationSet, undefined)).toBe('indeterminate')
  for (const snapshot of [
    '',
    'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: product\n',
    `${currentProductApplicationSet}\n---\nkind: ConfigMap\n`,
    yamlDirective,
    yaml11LineBreak,
    crossRowAliasBase,
    productElementsAliased,
    anchorInUnrelatedRow,
    flowMapInUnrelatedRow,
    tagInUnrelatedRow,
    duplicateKeyInUnrelatedRow,
    unknownKeyInUnrelatedRow,
    reorderedRowStart,
    interRowComment,
    blankLineInList,
    duplicateBaynByPath,
    duplicateBaynByStage,
    missingBayn,
    malformedAppElement,
    unsupportedGenerator,
    elementsYamlGenerator,
    twoTopLevelGenerators,
  ]) {
    expect(baynProductApplicationSetSnapshot(snapshot)).toBeUndefined()
    expect(evaluateProductApplicationSetChange(currentProductApplicationSet, snapshot)).toBe('indeterminate')
  }
})

test('Bayn publication planner files do not trigger bayn-build-push on merge', () => {
  expect(matchesPaths('packages/scripts/src/bayn/plan-publication.ts', workflow.on.push.paths)).toBe(false)
  expect(matchesPaths('packages/scripts/src/bayn/publication-plan.test.ts', workflow.on.push.paths)).toBe(false)
})
