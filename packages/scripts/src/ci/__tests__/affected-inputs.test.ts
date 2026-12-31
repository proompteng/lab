import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, normalize, resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { changedRange, matchesOnlyPaths, matchesPaths, parseTargets, selectAffectedInputs } from '../affected-inputs'
import { loadImpactMap, matchesGlob, selectImpactPlan } from '../impact-router'

const before = {
  lockfileVersion: 1,
  configVersion: 1,
  workspaces: {
    '': { name: 'root' },
    'apps/landing': { name: 'landing', dependencies: {} },
    'services/bayn': { name: 'bayn', dependencies: { client: '^1.0.0' } },
  },
  packages: {
    client: ['client@1.0.0', '', { dependencies: { dayjs: '^1.0.0' } }, 'client-integrity'],
    dayjs: ['dayjs@1.0.0', '', {}, 'old-integrity'],
  },
}
const after = {
  ...before,
  workspaces: {
    ...before.workspaces,
    'apps/landing': { name: 'landing', dependencies: { mermaid: '^11.0.0' } },
  },
  packages: {
    ...before.packages,
    mermaid: ['mermaid@11.0.0', '', { dependencies: { dayjs: '^2.0.0' } }, 'mermaid-integrity'],
    dayjs: ['dayjs@2.0.0', '', {}, 'new-integrity'],
    'client/dayjs': before.packages.dayjs,
  },
}
const targets = {
  bayn: { workspaces: ['', 'services/bayn'], paths: ['services/bayn/**', 'bun.lock', '**/package.json'] },
  landing: { workspaces: ['', 'apps/landing'], paths: ['apps/landing/**', 'bun.lock', '**/package.json'] },
}
const tengriPublisherPath = '.github/workflows/tengri-images.yml'
const baynPostgresTestHelpers = [
  'services/bayn/src/testing/postgres-template.test-support.ts',
  'services/bayn/tools/ci/postgres-file-preload.ts',
  'services/bayn/tools/ci/postgres-test-databases.ts',
] as const

const publicationWorkflows = readdirSync('.github/workflows').filter((filename) => {
  if (!/\.ya?ml$/.test(filename)) return false
  return (
    ['aranzal-ci.yml', 'tengri-images.yml', 'restate-images.yml', 'temporal-worker-images.yml'].includes(filename) ||
    readFileSync(`.github/workflows/${filename}`, 'utf8').includes('uses: ./.github/workflows/nix-oci-build-common.yml')
  )
})

test.each(publicationWorkflows)('%s keeps native work scoped to runtime inputs', (filename) => {
  const workflow: unknown = Bun.YAML.parse(readFileSync(`.github/workflows/${filename}`, 'utf8'))
  for (const event of ['push', 'pull_request']) {
    const input = property(property(workflow, 'on'), event)
    if (input === undefined || input === null) continue
    const paths = property(input, 'paths')
    if (paths === undefined) continue
    if (!Array.isArray(paths)) throw new Error(`Missing publication input boundaries: ${filename}`)
    const patterns = paths.map(text)
    for (const file of [
      `.github/workflows/${filename}`,
      '.github/workflows/nix-oci-build-common.yml',
      '.github/actions/setup-nix-toolchain/action.yml',
      'packages/scripts/src/shared/oci.ts',
      'packages/scripts/src/shared/cli.ts',
      'nix/ci-nix-oci-summary.sh',
      'nix/ci-run-timed.sh',
      'argocd/applications/kargo/warehouses.yaml',
      'packages/scripts/src/tengri/release-workflows.test.ts',
      'packages/scripts/src/tengri/__tests__/schema.test.ts',
      'packages/scripts/src/shared/__tests__/restate-resilience-contract.test.ts',
    ])
      expect(matchesPaths(file, patterns)).toBe(
        (filename === 'restate-images.yml' && file === '.github/workflows/restate-images.yml') ||
          (event === 'push' && filename === 'tengri-images.yml' && file === tengriPublisherPath) ||
          (event === 'pull_request' &&
            ['attic-build-push.yaml', 'relay.yml'].includes(filename) &&
            file === `.github/workflows/${filename}`) ||
          (event === 'pull_request' &&
            filename === 'opencode-ci.yml' &&
            ['.github/workflows/opencode-ci.yml', '.github/workflows/nix-oci-build-common.yml'].includes(file)),
      )
    for (const file of [
      'nix/cache-push.sh',
      'nix/oci-push.sh',
      'nix/oci-inspect-archive.sh',
      'nix/oci-release-contract.sh',
    ]) {
      expect(matchesPaths(file, patterns)).toBe(
        event === 'push' && ['arc-runner-build-push.yml', 'opencode-build-push.yml'].includes(filename),
      )
    }
  }
})

test('native PR validation preserves image publication and cache warming boundaries', () => {
  const workflow: unknown = Bun.YAML.parse(readFileSync('.github/workflows/nix-oci-build-common.yml', 'utf8'))
  const indexInput = property(property(property(workflow, 'on'), 'workflow_call'), 'inputs')
  expect(property(indexInput, 'publish_index')).toEqual({
    description: 'Publish the index here; disable only when the caller prepares a verified image cohort',
    required: false,
    type: 'boolean',
    default: true,
  })
  const jobs = property(workflow, 'jobs')
  const steps = property(property(jobs, 'build-platform'), 'steps')
  if (!Array.isArray(steps)) throw new Error('Missing native build steps')
  const stepCondition = (name: string) =>
    property(
      steps.find((step) => property(step, 'name') === name),
      'if',
    )
  const conditions = [
    [stepCondition('Push platform image without Docker'), 'publish'],
    [property(property(jobs, 'publish-index'), 'if'), 'index'],
    [stepCondition('Warm Nix build outputs in Attic'), 'warm'],
  ] as const
  for (const [event, ref, publishOnDispatch, publish, warm] of [
    ['pull_request', 'refs/pull/1/merge', false, false, false],
    ['pull_request', 'refs/heads/main', true, false, false],
    ['push', 'refs/heads/main', false, true, true],
    ['push', 'refs/heads/feature', true, false, false],
    ['workflow_dispatch', 'refs/heads/main', false, true, true],
    ['workflow_dispatch', 'refs/heads/feature', false, false, false],
    ['workflow_dispatch', 'refs/heads/feature', true, true, false],
  ] as const) {
    for (const publishIndex of [true, false]) {
      for (const [condition, boundary] of conditions) {
        const expression = text(condition).replace(/^\s*\$\{\{|\}\}\s*$/g, '')
        expect(
          runInNewContext(expression, {
            github: { event_name: event, ref },
            inputs: { publish_on_dispatch: publishOnDispatch, publish_index: publishIndex },
          }),
        ).toBe(boundary === 'warm' ? warm : publish && (boundary !== 'index' || publishIndex))
      }
    }
  }
})

test('Aranzal publishes only tested runtime and GitOps changes on upstream main', () => {
  const workflow: unknown = Bun.YAML.parse(readFileSync('.github/workflows/aranzal-ci.yml', 'utf8'))
  const paths = property(property(property(workflow, 'on'), 'push'), 'paths')
  if (!Array.isArray(paths)) throw new Error('Missing Aranzal push paths')
  for (const file of ['src/main.rs', 'src/service/http.rs', 'Cargo.lock', 'Cargo.toml', '.dockerignore', 'Dockerfile'])
    expect(matchesPaths(`services/aranzal/${file}`, paths.map(text))).toBe(true)
  for (const file of ['python/fit.py', 'tests/test_fit.py', 'proof/Main.lean', 'README.md'])
    expect(matchesPaths(`services/aranzal/${file}`, paths.map(text))).toBe(false)
  expect(matchesPaths('argocd/applications/aranzal/deployment.yaml', paths.map(text))).toBe(true)

  const jobs = property(workflow, 'jobs')
  const build = property(jobs, 'build')
  const publish = property(jobs, 'publish')
  expect(property(build, 'needs')).toBe('test')
  expect(property(publish, 'needs')).toBe('build')
  const steps = property(build, 'steps')
  if (!Array.isArray(steps)) throw new Error('Missing Aranzal build steps')
  const options = property(
    steps.find((step) => String(property(step, 'uses')).startsWith('docker/build-push-action@')),
    'with',
  )
  const push = text(property(options, 'push')).replace(/^\s*\$\{\{|\}\}\s*$/g, '')
  for (const [event, ref, repository, builds, publishes] of [
    ['pull_request', 'refs/pull/1/merge', 'proompteng/lab', true, false],
    ['merge_group', 'refs/heads/gh-readonly-queue/main/pr-1', 'proompteng/lab', false, false],
    ['push', 'refs/heads/main', 'proompteng/lab', true, true],
    ['push', 'refs/heads/main', 'fork/lab', false, false],
    ['push', 'refs/heads/other', 'proompteng/lab', false, false],
  ] as const) {
    const context = { github: { event_name: event, ref, repository } }
    const buildsImage = runInNewContext(text(property(build, 'if')), context)
    expect(buildsImage).toBe(builds)
    expect(buildsImage && runInNewContext(push, context)).toBe(publishes)
    expect(runInNewContext(text(property(publish, 'if')), context)).toBe(publishes)
  }
})

test('Attic PR validation receives no cache credential and pins its reviewed source', () => {
  const workflow: unknown = Bun.YAML.parse(readFileSync('.github/workflows/attic-build-push.yaml', 'utf8'))
  const jobs = property(workflow, 'jobs')
  const validation = property(jobs, 'validate')
  const publication = property(jobs, 'build-and-push')
  expect(property(validation, 'secrets')).toBeUndefined()
  expect(property(property(validation, 'with'), 'source_revision')).toBe('${{ github.event.pull_request.head.sha }}')
  const credentials = property(publication, 'secrets')
  expect(Object.keys(credentials as Record<string, unknown>)).toEqual(['ATTIC_TOKEN'])
  const tokenExpression = text(property(credentials, 'ATTIC_TOKEN')).replace(/^\s*\$\{\{|\}\}\s*$/g, '')
  for (const event of ['pull_request', 'push', 'workflow_dispatch']) {
    for (const ref of ['refs/pull/1/merge', 'refs/heads/feature', 'refs/heads/main']) {
      const context = { github: { event_name: event, ref }, secrets: { ATTIC_TOKEN: 'synthetic-upload-token' } }
      expect(runInNewContext(text(property(validation, 'if')), context)).toBe(event === 'pull_request')
      const publishes = runInNewContext(text(property(publication, 'if')), context)
      expect(publishes).toBe(event !== 'pull_request')
      const forwardedToken = publishes ? runInNewContext(tokenExpression, context) : ''
      expect(forwardedToken).toBe(event !== 'pull_request' && ref === 'refs/heads/main' ? 'synthetic-upload-token' : '')
    }
  }
})

test('OpenCode CLI changes publish only the owning image', () => {
  for (const [filename, expected] of [
    ['bayn-build-push.yml', false],
    ['opencode-build-push.yml', true],
  ] as const) {
    const workflow: unknown = Bun.YAML.parse(readFileSync(`.github/workflows/${filename}`, 'utf8'))
    const paths = property(property(property(workflow, 'on'), 'push'), 'paths')
    if (!Array.isArray(paths)) throw new Error(`Missing publication inputs: ${filename}`)
    expect(matchesPaths('nix/images/opencode-cli.nix', paths.map(text))).toBe(expected)
  }
})

test('bayn-build-push.yml excludes only the PostgreSQL test helpers from main publication', () => {
  const filename = 'bayn-build-push.yml'
  const workflow: unknown = Bun.YAML.parse(readFileSync(`.github/workflows/${filename}`, 'utf8'))
  const paths = property(property(property(workflow, 'on'), 'push'), 'paths')
  if (!Array.isArray(paths)) throw new Error(`Missing publication inputs: ${filename}`)
  const patterns = paths.map(text)
  const selected = (files: readonly string[]) => files.some((file) => matchesPaths(file, patterns))
  const helpers = baynPostgresTestHelpers
  expect(selected(helpers)).toBe(false)
  for (const helper of helpers) {
    expect(patterns).toContain(`!${helper}`)
    expect(selected([helper])).toBe(false)
    expect(selected([helper.replace(/\.ts$/, '.runtime.ts')])).toBe(true)
  }
  for (const runtime of [
    'services/bayn/src/execution/controller.ts',
    'services/bayn/tools/control/compile-frozen-control.ts',
    'services/bayn/package.json',
    'nix/images/bayn-runtime-root.nix',
    'patches/effect@4.1.4.patch',
    'nix/images/bayn.nix',
    'argocd/applications/bayn/configmap.yaml',
  ]) {
    expect(selected([runtime])).toBe(true)
    expect(selected([...helpers, runtime])).toBe(true)
    expect(selected([runtime, ...helpers])).toBe(true)
  }
  for (const orchestration of [`.github/workflows/${filename}`, '.github/workflows/nix-oci-build-common.yml'])
    expect(selected([...helpers, orchestration])).toBe(false)
})

const collectBaynImportClosure = (entryPoints: readonly string[]): string[] => {
  const visited = new Set<string>()
  const queue = [...entryPoints]
  const resolveBaynModule = (fromFile: string, specifier: string): string | undefined => {
    const base = specifier.startsWith('@/')
      ? `services/bayn/${specifier.slice(2)}`
      : specifier.startsWith('.')
        ? normalize(join(dirname(fromFile), specifier)).replaceAll('\\', '/')
        : undefined
    if (base === undefined) return undefined
    for (const candidate of [base, `${base}.ts`, `${base}/index.ts`]) {
      if (existsSync(candidate)) return candidate
    }
    throw new Error(`Unresolved Bayn import "${specifier}" from ${fromFile}`)
  }
  while (queue.length > 0) {
    const file = queue.shift()!
    if (visited.has(file)) continue
    visited.add(file)
    const source = readFileSync(file, 'utf8')
    for (const match of source.matchAll(
      /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    )) {
      const target = resolveBaynModule(file, match[1]!)
      if (target !== undefined && !visited.has(target)) queue.push(target)
    }
  }
  return [...visited].sort()
}

test('OpenCode publication, PR validation, and Nix sourcePaths stay scoped to its exact Bayn import closure', () => {
  const pushWorkflow: unknown = Bun.YAML.parse(readFileSync('.github/workflows/opencode-build-push.yml', 'utf8'))
  const prWorkflow: unknown = Bun.YAML.parse(readFileSync('.github/workflows/opencode-ci.yml', 'utf8'))
  const pushPaths = property(property(property(pushWorkflow, 'on'), 'push'), 'paths')
  const prPaths = property(property(property(prWorkflow, 'on'), 'pull_request'), 'paths')
  if (!Array.isArray(pushPaths) || !Array.isArray(prPaths)) throw new Error('Missing OpenCode trigger paths')
  const pushPatterns = pushPaths.map(text)
  const prPatterns = prPaths.map(text)

  const nixSource = readFileSync('nix/images/opencode.nix', 'utf8')
  const sourcePathsBlock = nixSource.match(/sourcePaths = \[([\s\S]*?)\];/)?.[1]
  if (sourcePathsBlock === undefined) throw new Error('Missing sourcePaths in nix/images/opencode.nix')
  const nixSourcePaths = [...sourcePathsBlock.matchAll(/"([^"]+)"/g)].map((match) => match[1]!)

  const closure = collectBaynImportClosure([
    'services/bayn/src/opencode-command.ts',
    'services/bayn/src/opencode/server.integration.test.ts',
  ])
  expect(closure.length).toBeGreaterThan(0)
  for (const file of closure) {
    expect(
      nixSourcePaths.some((prefix) => file === prefix || file.startsWith(`${prefix}/`)),
      `nix/images/opencode.nix sourcePaths missing ${file}`,
    ).toBe(true)
    expect(matchesPaths(file, pushPatterns), `opencode-build-push.yml missing ${file}`).toBe(true)
    expect(matchesPaths(file, prPatterns), `opencode-ci.yml missing ${file}`).toBe(true)
  }

  for (const runtime of [
    'services/opencode/start.sh',
    'services/bayn/package.json',
    'services/bayn/tsconfig.json',
    'nix/images/opencode.nix',
    'nix/images/bayn-runtime-root.nix',
    'nix/oci-push.sh',
    'package.json',
    'tsconfig.base.json',
    'patches/effect@4.1.4.patch',
  ]) {
    expect(matchesPaths(runtime, pushPatterns), runtime).toBe(true)
  }

  for (const unrelated of [
    'services/bayn/src/execution/controller.ts',
    'services/bayn/src/strategy/intraday-momentum/decision.ts',
    'services/bayn/migrations/0278_order_execution_latency_evidence.ts',
    'services/bayn/tools/control/compile-frozen-control.ts',
    'services/bayn/README.md',
    'apps/landing/package.json',
    'argocd/applicationsets/platform.yaml',
    ...baynPostgresTestHelpers,
  ]) {
    expect(matchesPaths(unrelated, pushPatterns), `push:${unrelated}`).toBe(false)
    expect(matchesPaths(unrelated, prPatterns), `pr:${unrelated}`).toBe(false)
  }
})

test('OpenCode PR validation selects the PR head without publication secrets', () => {
  const validation: unknown = Bun.YAML.parse(readFileSync('.github/workflows/opencode-ci.yml', 'utf8'))
  const publication: unknown = Bun.YAML.parse(readFileSync('.github/workflows/opencode-build-push.yml', 'utf8'))
  const image = property(property(validation, 'jobs'), 'image')
  expect(property(image, 'secrets')).toBeUndefined()
  expect(property(image, 'if')).toBeUndefined()
  expect(property(property(property(publication, 'jobs'), 'image'), 'needs')).toBe('changes')
  expect(property(property(validation, 'permissions'), 'contents')).toBe('read')
  const source = text(property(property(image, 'with'), 'source_revision')).replace(/^\$\{\{\s*|\s*\}\}$/g, '')
  expect(
    runInNewContext(source, {
      github: { sha: 'merge-commit', event: { pull_request: { head: { sha: 'reviewed-pr-head' } } } },
    }),
  ).toBe('reviewed-pr-head')

  const selected = (workflow: unknown, event: string, ref: string, file: string) => {
    const trigger = property(property(workflow, 'on'), event)
    if (trigger === undefined) return false
    const paths = property(trigger, 'paths')
    const branches = property(trigger, 'branches')
    if (!Array.isArray(paths)) throw new Error('Missing OpenCode input paths')
    return (
      matchesPaths(file, paths.map(text)) &&
      (!Array.isArray(branches) || matchesPaths(ref.replace(/^refs\/heads\//, ''), branches.map(text)))
    )
  }
  for (const [event, ref, file, validate, publish] of [
    ['pull_request', 'refs/pull/42/merge', '.github/workflows/opencode-ci.yml', true, false],
    ['pull_request', 'refs/pull/42/merge', '.github/workflows/nix-oci-build-common.yml', true, false],
    ['pull_request', 'refs/pull/42/merge', 'services/opencode/start.sh', true, false],
    ['pull_request_target', 'refs/heads/main', 'services/opencode/start.sh', false, false],
    ['push', 'refs/heads/main', 'services/opencode/start.sh', false, true],
    ['push', 'refs/heads/feature', 'services/opencode/start.sh', false, false],
    ['push', 'refs/heads/main', '.github/workflows/nix-oci-build-common.yml', false, false],
    ['workflow_dispatch', 'refs/heads/main', 'services/opencode/start.sh', false, false],
  ] as const) {
    expect(selected(validation, event, ref, file)).toBe(validate)
    expect(selected(publication, event, ref, file)).toBe(publish)
  }
  for (const helper of baynPostgresTestHelpers)
    expect(selected(validation, 'pull_request', 'refs/pull/42/merge', helper)).toBe(false)
})

test('Bayn push triggers cover exactly the installed Bun workspace manifests', () => {
  const { image } = parseTargets("image: ['', 'services/bayn']", '', '.github/workflows/bayn-build-push.yml', 'push')
  const lock = Bun.JSONC.parse(readFileSync('bun.lock', 'utf8'))
  const manifests = Object.keys(lock.workspaces).map((path) => (path ? `${path}/package.json` : 'package.json'))
  const dependencies = { image: { workspaces: image.workspaces, paths: [] } }

  expect(manifests.filter((file) => matchesPaths(file, image.paths))).toEqual(
    manifests.filter((file) => selectAffectedInputs([file], dependencies, lock, lock).image),
  )
  expect(matchesPaths('bun.lock', image.paths)).toBe(true)
})

test('Bayn publication ignores Froussard-only dependencies and still selects Bayn runtime changes', () => {
  const configured = parseTargets("image: ['', 'services/bayn']", '', '.github/workflows/bayn-build-push.yml', 'push')
  const prior = {
    ...before,
    workspaces: { ...before.workspaces, 'apps/froussard': { name: 'froussard', dependencies: {} } },
  }
  const next = {
    ...prior,
    workspaces: {
      ...prior.workspaces,
      'apps/froussard': { name: 'froussard', dependencies: { '@restatedev/restate-sdk': '1.16.5' } },
    },
    packages: {
      ...prior.packages,
      '@restatedev/restate-sdk': ['@restatedev/restate-sdk@1.16.5', '', {}, 'sdk-integrity'],
    },
  }
  expect(selectAffectedInputs(['bun.lock', 'apps/froussard/package.json'], configured, prior, next).image).toBe(false)
  expect(selectAffectedInputs(['services/bayn/src/runtime.ts'], configured, prior, next).image).toBe(true)
  expect(selectAffectedInputs(['services/bayn/package.json'], configured, prior, next).image).toBe(true)
  expect(
    selectAffectedInputs(['services/bayn/README.md', 'argocd/applications/bayn/README.md'], configured, prior, next)
      .image,
  ).toBe(false)
  expect(selectAffectedInputs(['argocd/applications/bayn/postgres-cluster.yaml'], configured, prior, next).image).toBe(
    true,
  )
  const changedDependency = {
    ...next,
    packages: { ...next.packages, client: ['client@1.1.0', '', {}, 'new-integrity'] },
  }
  expect(selectAffectedInputs(['bun.lock'], configured, prior, changedDependency).image).toBe(true)
})

test('App source changes do not force dependency downloads; dependency input changes still do', () => {
  const workflow: unknown = Bun.YAML.parse(readFileSync('.github/workflows/product-nix-images.yml', 'utf8'))
  const jobs = property(workflow, 'jobs')
  const steps = property(property(jobs, 'changes'), 'steps')
  if (!Array.isArray(steps)) throw new Error('Missing product planner')
  const inputs = property(
    steps.find((step) => property(step, 'id') === 'filter'),
    'with',
  )
  const configured = parseTargets(
    text(property(inputs, 'workspaces')),
    text(property(inputs, 'filters')),
    '',
    'pull_request',
  )
  const paths = property(property(property(workflow, 'on'), 'pull_request'), 'paths')
  expect(paths).toEqual(configured.app_dependencies.paths)
  const workspaces = Object.fromEntries(
    Object.values(configured)
      .flatMap((target) => target.workspaces)
      .map((path) => [path, { name: path || 'root' }]),
  )
  const lock = { ...before, workspaces: { ...workspaces, ...before.workspaces } }
  for (const file of ['apps/app/src/routes/index.tsx', 'packages/design/src/button.tsx']) {
    const plan = selectAffectedInputs([file], configured, lock, lock)
    expect(plan.app).toBe(true)
    expect(plan.app_dependencies).toBe(false)
  }
  for (const file of [
    'apps/app/package.json',
    'packages/design/package.json',
    'patches/example.patch',
    'bunfig.toml',
    '.npmrc',
    'nix/images/app.nix',
    'nix/images/relativize-bun-cache.sh',
    'nix/check-bun-dependency-closure.sh',
  ]) {
    expect(selectAffectedInputs([file], configured, lock, lock).app_dependencies).toBe(true)
  }
  for (const file of [
    'apps/app/src/routes/index.tsx',
    'apps/landing/src/components/tengri/desktop-dock.tsx',
    'apps/docs/content/index.mdx',
    'apps/synthesis/src/app.tsx',
    'argocd/applications/docs/service.yaml',
    'nix/images/docs.nix',
    'packages/scripts/src/ci/affected-inputs.ts',
  ]) {
    expect(matchesPaths(file, configured.app_dependencies.paths), file).toBe(false)
  }
  const expression = text(property(property(jobs, 'build-app'), 'if')).replaceAll(
    'needs.verify-app-dependency-closure',
    'needs["verify-app-dependency-closure"]',
  )
  for (const result of ['success', 'skipped', 'failure', 'cancelled']) {
    for (const dependenciesRequired of [true, false])
      for (const planner of ['success', 'failure'])
        for (const cancelled of [true, false]) {
          expect(
            runInNewContext(expression, {
              github: { event_name: 'push', ref: 'refs/heads/main' },
              needs: {
                changes: { result: planner, outputs: { app: 'true', app_dependencies: String(dependenciesRequired) } },
                'verify-app-dependency-closure': { result },
              },
              cancelled: () => cancelled,
            }),
          ).toBe(
            !cancelled &&
              planner === 'success' &&
              (result === 'success' || (!dependenciesRequired && result === 'skipped')),
          )
        }
  }
  const output = text(property(property(property(jobs, 'changes'), 'outputs'), 'app_dependencies')).replace(
    /^\$\{\{\s*|\s*\}\}$/g,
    '',
  )
  for (const selected of [true, false]) {
    expect(
      String(
        runInNewContext(output, {
          github: { event_name: 'workflow_dispatch' },
          steps: { manual: { outputs: { app: String(selected) } } },
          fromJSON: () => {
            throw new Error('manual builds must not read a skipped planner')
          },
        }),
      ),
    ).toBe(String(selected))
  }
})

test('runtime, dependency and image-definition changes still publish the complete release cohort', () => {
  for (const filename of ['ofz.yaml', 'tengri-images.yml', 'product-nix-images.yml']) {
    const workflow: unknown = Bun.YAML.parse(readFileSync(`.github/workflows/${filename}`, 'utf8'))
    const paths = property(property(property(workflow, 'on'), 'push'), 'paths')
    if (!Array.isArray(paths)) throw new Error('Missing cohort publication inputs')
    for (const file of [
      'services/tengri/src/activity.rs',
      'services/nanoagent/browser.go',
      'services/ofz/src/lib.rs',
      'apps/landing/src/components/tengri/chrome-app.tsx',
      'proto/proompteng/authz/v1/authz.proto',
      'nix/images/ofz.nix',
      'nix/images/proompteng.nix',
      'nix/packages.nix',
      'bun.lock',
      'package.json',
      'bunfig.toml',
      '.npmrc',
      'patches/example.patch',
      'tsconfig.base.json',
      'nix/images/relativize-bun-cache.sh',
    ]) {
      expect(matchesPaths(file, paths.map(text))).toBe(true)
    }
  }
})

test('CI publishing and cache helpers retain script validation', () => {
  const workflow: unknown = Bun.YAML.parse(readFileSync('.github/workflows/scripts-ci.yml', 'utf8'))
  for (const event of ['push', 'pull_request']) {
    const paths = property(property(property(workflow, 'on'), event), 'paths')
    if (!Array.isArray(paths)) throw new Error('Missing script validation inputs')
    for (const file of [
      '.github/workflows/nix-oci-build-common.yml',
      '.github/actions/setup-nix-toolchain/action.yml',
      'packages/scripts/src/shared/oci.ts',
      'nix/cache-push.sh',
      'nix/ci-run-timed.sh',
      'nix/oci-release-contract.sh',
      'nix/check-bun-dependency-closure.sh',
    ])
      expect(matchesPaths(file, paths.map(text))).toBe(true)
  }
})

test('a Landing dependency addition and hoist move do not rebuild Bayn', () => {
  expect(selectAffectedInputs(['bun.lock', 'apps/landing/package.json'], targets, before, after)).toEqual({
    bayn: false,
    landing: true,
  })
})

test('unrelated workspace metadata does not rebuild another service', () => {
  expect(selectAffectedInputs(['apps/landing/package.json'], targets, before, before).bayn).toBe(false)
})

test('native PR validation skips Bun metadata while production publishes the complete source cohort', () => {
  const workflow = Bun.YAML.parse(readFileSync('.github/workflows/tengri-images.yml', 'utf8'))
  for (const event of ['pull_request', 'push']) {
    const paths = property(property(property(workflow, 'on'), event), 'paths')
    if (!Array.isArray(paths)) throw new Error('Missing native image trigger paths')
    expect(paths.some((pattern) => matchesGlob('bun.lock', text(pattern)))).toBe(event === 'push')
    expect(paths.some((pattern) => matchesGlob('packages/scripts/package.json', text(pattern)))).toBe(false)
  }
})

test('Ofz implementation keeps runtime qualification and production packages one source cohort', () => {
  const workflow = Bun.YAML.parse(readFileSync('.github/workflows/tengri-images.yml', 'utf8'))
  for (const event of ['pull_request', 'push']) {
    const paths = property(property(property(workflow, 'on'), event), 'paths')
    if (!Array.isArray(paths)) throw new Error('Missing native image trigger paths')
    for (const file of ['services/ofz/README.md', 'nix/images/ofz.nix']) {
      expect(paths.some((pattern) => matchesGlob(file, text(pattern)))).toBe(event === 'push')
    }
    for (const file of [
      'services/ofz/src/lib.rs',
      'services/ofz/src/main.rs',
      'services/ofz/Cargo.toml',
      'services/ofz/Cargo.lock',
      'services/ofz/build.rs',
      'services/ofz/migrations/0001_control.sql',
      'services/ofz/schema.zed',
      'services/ofz/operations.json',
      'services/ofz/test-control.sh',
      'proto/proompteng/authz/v1/authz.proto',
    ]) {
      expect(paths.some((pattern) => matchesGlob(file, text(pattern)))).toBe(true)
    }
  }
})

test('Ofz publication helpers use script CI without waking service qualification', () => {
  const workflow = Bun.YAML.parse(readFileSync('.github/workflows/ofz.yaml', 'utf8'))
  const pushPaths = property(property(property(workflow, 'on'), 'push'), 'paths')
  if (!Array.isArray(pushPaths)) throw new Error('Missing Ofz image trigger paths')
  for (const paths of [pushPaths.map(text), prServiceTargets().ofz.paths]) {
    for (const file of [
      'packages/scripts/src/shared/oci.ts',
      'packages/scripts/src/shared/cli.ts',
      'nix/oci-push.sh',
      'nix/oci-inspect-archive.sh',
      'nix/oci-release-contract.sh',
      'nix/ci-run-timed.sh',
      '.github/actions/setup-nix-toolchain/action.yml',
    ]) {
      expect(matchesPaths(file, paths)).toBe(false)
    }
  }
})

test('Ofz PR validation selects its identity fixture dependency changes', () => {
  const configured = { ofz: prServiceTargets().ofz }
  const base = {
    ...before,
    workspaces: {
      ...before.workspaces,
      'packages/backend': { name: '@proompteng/backend' },
      'packages/design': { name: '@proompteng/design' },
      'services/golink': { name: '@proompteng/golink', dependencies: { dayjs: '^1.0.0' } },
    },
  }
  const unrelated = {
    ...base,
    workspaces: { ...base.workspaces, 'services/golink': { name: '@proompteng/golink', dependencies: {} } },
  }
  const identity = {
    ...base,
    workspaces: { ...base.workspaces, 'apps/landing': after.workspaces['apps/landing'] },
    packages: after.packages,
  }
  expect(selectAffectedInputs(['bun.lock'], configured, base, unrelated)).toEqual({ ofz: false })
  expect(selectAffectedInputs(['bun.lock'], configured, base, identity)).toEqual({ ofz: true })
  expect(selectAffectedInputs(['services/ofz/src/main.rs'], configured, base, base)).toEqual({ ofz: true })
})

test('a changed transitive dependency still runs its consumers', () => {
  const upgraded = { ...before, packages: { ...before.packages, dayjs: after.packages.dayjs } }
  expect(selectAffectedInputs(['bun.lock'], targets, before, upgraded)).toEqual({ bayn: true, landing: false })
})

test('integrity changes and root install configuration still run consumers', () => {
  const repacked = { ...before, packages: { ...before.packages, dayjs: ['dayjs@1.0.0', '', {}, 'new-integrity'] } }
  expect(selectAffectedInputs(['bun.lock'], targets, before, repacked).bayn).toBe(true)
  expect(selectAffectedInputs(['bun.lock'], targets, before, { ...before, configVersion: 0 })).toEqual({
    bayn: true,
    landing: true,
  })
  expect(selectAffectedInputs(['package.json'], targets, before, before)).toEqual({ bayn: true, landing: true })
})

test.each(['optionalDependencies', 'peerDependencies', 'devDependencies'])('tracks installed workspace %s', (field) => {
  const lock = {
    ...before,
    workspaces: { ...before.workspaces, 'services/bayn': { name: 'bayn', [field]: { dayjs: '*' } } },
  }
  const upgraded = { ...lock, packages: { ...lock.packages, dayjs: after.packages.dayjs } }
  expect(selectAffectedInputs(['bun.lock'], targets, lock, upgraded).bayn).toBe(true)
})

test('follows tarball metadata and scoped nested resolutions without confusing package scopes with parents', () => {
  const lock = {
    ...before,
    workspaces: {
      ...before.workspaces,
      'services/bayn': { name: '@scope/bayn', dependencies: { '@lib/client': '*' } },
    },
    packages: {
      ...before.packages,
      '@lib/client': ['@lib/client@https://example.com/client.tgz', { dependencies: { dayjs: '*' } }, 'integrity'],
      '@lib/dayjs': ['wrong-scope@1.0.0', '', {}, 'wrong-integrity'],
      '@lib/client/dayjs': before.packages.dayjs,
    },
  }
  const upgraded = { ...lock, packages: { ...lock.packages, '@lib/client/dayjs': after.packages.dayjs } }
  expect(selectAffectedInputs(['bun.lock'], targets, lock, upgraded).bayn).toBe(true)
  const rehoisted = { ...lock, packages: { ...before.packages, '@lib/client': lock.packages['@lib/client'] } }
  expect(selectAffectedInputs(['bun.lock'], targets, lock, rehoisted).bayn).toBe(false)
})

test('detects changed dependency edges even when the installed version set is unchanged', () => {
  const lock = {
    ...before,
    workspaces: { ...before.workspaces, 'services/bayn': { name: 'bayn', dependencies: { client: '*', other: '*' } } },
    packages: {
      ...before.packages,
      other: ['other@1.0.0', '', { dependencies: { dayjs: '*' } }, 'other-integrity'],
      'other/dayjs': after.packages.dayjs,
    },
  }
  const swapped = {
    ...lock,
    packages: { ...lock.packages, 'client/dayjs': after.packages.dayjs, 'other/dayjs': before.packages.dayjs },
  }
  expect(selectAffectedInputs(['bun.lock'], targets, lock, swapped).bayn).toBe(true)
})

test('tracks linked workspace manifests, handles cycles, and ignores absent peers', () => {
  const lock = {
    ...before,
    workspaces: {
      ...before.workspaces,
      'services/bayn': { name: 'bayn', dependencies: { shared: 'workspace:*' } },
      'packages/shared': { name: 'shared', dependencies: { client: '*' }, peerDependencies: { absent: '*' } },
    },
    packages: {
      ...before.packages,
      shared: ['shared@workspace:packages/shared'],
      client: ['client@1.0.0', '', { dependencies: { shared: 'workspace:*' } }, 'integrity'],
    },
  }
  expect(selectAffectedInputs(['packages/shared/package.json'], targets, lock, lock).bayn).toBe(true)
  expect(selectAffectedInputs(['bun.lock'], targets, lock, lock).bayn).toBe(false)
})

test('new workspaces run validation and invalid metadata cannot silently skip it', () => {
  const added = { ...before, workspaces: { ...before.workspaces, 'services/new': { name: 'new' } } }
  expect(
    selectAffectedInputs(['bun.lock'], { new: { workspaces: ['services/new'], paths: [] } }, before, added).new,
  ).toBe(true)
  expect(() => selectAffectedInputs(['bun.lock'], targets, {}, before)).toThrow('Unsupported Bun lockfile')
  expect(() => selectAffectedInputs(['bun.lock'], targets, before, { ...before, packages: {} })).toThrow(
    'Unresolved dependency',
  )
})

test('preserves ordered path exclusions and native source changes', () => {
  expect(matchesPaths('src/helper.test.ts', ['src/**', '!src/**/*.test.ts'])).toBe(false)
  expect(matchesPaths('src/keep.test.ts', ['src/**', '!src/**/*.test.ts', 'src/keep.test.ts'])).toBe(true)
  expect(selectAffectedInputs(['services/bayn/src/runtime.ts'], targets, before, before).bayn).toBe(true)
  expect(selectAffectedInputs(['services/bayn/fixtures/package.json'], targets, before, before).bayn).toBe(true)
})

const property = (value: unknown, key: string): unknown => {
  if (!value || typeof value !== 'object') throw new Error(`Missing workflow object for ${key}`)
  return Object.entries(value).find(([name]) => name === key)?.[1]
}
const text = (value: unknown): string => {
  if (typeof value !== 'string') throw new Error('Expected workflow text')
  return value
}

const prServiceTargets = () => {
  const router: unknown = Bun.YAML.parse(readFileSync('.github/workflows/pull-request.yml', 'utf8'))
  const steps = property(property(property(router, 'jobs'), 'plan'), 'steps')
  if (!Array.isArray(steps)) throw new Error('Missing CI planner steps')
  const planner = steps.filter((step) => property(step, 'uses') === './.github/actions/affected-inputs')
  if (planner.length !== 1) throw new Error('Expected a single PR affected-inputs plan')
  const [step] = planner
  expect(step).toMatchObject({ id: 'pr_inputs', if: "github.event_name == 'pull_request'" })
  const inputs = property(step, 'with')
  return parseTargets(text(property(inputs, 'workspaces')), text(property(inputs, 'filters')), '', 'pull_request')
}

test('one PR plan skips unrelated workspace and lock changes without dropping owning suites', () => {
  const configured = prServiceTargets()
  const lock = Bun.JSONC.parse(readFileSync('bun.lock', 'utf8')) as { workspaces: Record<string, object> }
  const changeWorkspace = (workspace: string) => ({
    ...lock,
    workspaces: {
      ...lock.workspaces,
      [workspace]: { ...lock.workspaces[workspace], version: '0.0.999' },
    },
  })
  const unrelated = changeWorkspace('services/golink')
  const select = (files: string[], head = unrelated) =>
    Object.entries(selectAffectedInputs(files, configured, lock, head))
      .filter(([, affected]) => affected)
      .map(([id]) => id)
      .sort()
  const metadata = ['services/golink/package.json', 'bun.lock']
  expect(unrelated.workspaces['services/golink']).not.toEqual(lock.workspaces['services/golink'])
  expect(select(metadata)).toEqual([])
  expect(select(['docs/release-automation.md'])).toEqual([])
  expect(select(['packages/scripts/src/ci/affected-inputs.ts'])).toEqual([])
  const owned: [string, string[]][] = [
    ['apps/froussard/src/index.ts', ['froussard']],
    ['packages/agent-contracts/src/index.ts', ['froussard', 'jangar']],
    ['services/oirat/src/index.ts', ['oirat']],
    ['packages/discord/src/index.ts', ['jangar', 'oirat']],
    ['services/bumba/src/atlas/reconciliation.ts', ['bumba', 'jangar']],
    ['packages/temporal-bun-sdk/src/index.ts', ['bumba', 'jangar']],
    ['services/signal-publisher/src/index.ts', ['signal-publisher']],
    ['argocd/applications/torghut/clickhouse/service.yaml', ['signal-publisher']],
    ['apps/landing/src/components/tengri/desktop-dock.tsx', ['ofz']],
    ['proto/proompteng/authz/v1/authz.proto', ['ofz']],
    ['.github/workflows/bumba-ci.yml', ['bumba']],
    ['.github/workflows/nix-bun-dependency-closure.yml', ['bumba', 'froussard', 'jangar', 'oirat']],
    ['nix/check-bun-dependency-closure.sh', []],
    ['nix/images/bun-workspace-service.nix', ['bumba', 'froussard', 'oirat']],
    ['nix/images/bun-workspace-deps-source.nix', ['bumba', 'froussard', 'oirat']],
    ['nix/images/bun-workspace-deps-source.test.sh', ['bumba', 'froussard', 'oirat']],
    ['nix/images/prune-bun-dependency-metadata.sh', ['bumba', 'froussard', 'oirat']],
  ]
  for (const [file, expected] of owned) expect(select([...metadata, file]), file).toEqual(expected)

  const installed: [string, string[]][] = [
    ['apps/froussard', ['froussard']],
    ['services/oirat', ['oirat']],
    ['services/bumba', ['bumba', 'jangar', 'signal-publisher']],
    ['services/signal-publisher', ['signal-publisher']],
    ['apps/landing', ['ofz']],
  ]
  for (const [workspace, expected] of installed) {
    expect(lock.workspaces[workspace], workspace).toBeDefined()
    expect(select(['bun.lock'], changeWorkspace(workspace)), workspace).toEqual(expected)
  }
})

test('Jangar CI selects runtime and dependency changes without taking Agents or observability ownership', () => {
  const configured = { jangar: prServiceTargets().jangar }
  const lock = Bun.JSONC.parse(readFileSync('bun.lock', 'utf8')) as { packages: Record<string, unknown[]> }
  const unrelated = [
    'argocd/applications/agents/values.yaml',
    'argocd/applications/agents/agents-primitives-agentprovider.yaml',
    'charts/agents/templates/deployment.yaml',
    'argocd/applications/observability/graf-mimir-rules.yaml',
    'services/agents/src/server/control-plane.ts',
    'packages/codex/src/app-server-client.test.ts',
    'packages/temporal-bun-sdk/tests/client.test.ts',
    'packages/temporal-bun-sdk/README.md',
  ]
  for (const file of unrelated) expect(selectAffectedInputs([file], configured, lock, lock).jangar, file).toBe(false)

  for (const file of [
    'services/jangar/src/server/index.ts',
    'services/bumba/src/atlas/reconciliation.ts',
    'packages/agent-contracts/src/index.ts',
    'packages/codex/src/app-server-client.ts',
    'packages/cx-tools/src/index.ts',
    'packages/cx-tools/package.json',
    'packages/design/src/components/ui/button.tsx',
    'packages/discord/src/index.ts',
    'packages/otel/src/index.ts',
    'packages/temporal-bun-sdk/src/index.ts',
    'packages/design/package.json',
    'argocd/applications/jangar/deployment.yaml',
    '.github/workflows/jangar-ci.yml',
  ]) {
    expect(selectAffectedInputs([...unrelated, file], configured, lock, lock).jangar, file).toBe(true)
  }

  const upgraded = (name: string) => {
    const entry = lock.packages[name]
    if (!Array.isArray(entry)) throw new Error(`Missing lock entry for ${name}`)
    return { ...lock, packages: { ...lock.packages, [name]: [...entry.slice(0, -1), 'new-integrity'] } }
  }
  expect(selectAffectedInputs([...unrelated, 'bun.lock'], configured, lock, upgraded('vite')).jangar).toBe(true)
  expect(selectAffectedInputs([...unrelated, 'bun.lock'], configured, lock, upgraded('nitro')).jangar).toBe(false)
})

test('planner implementation, action, and map changes retain their owning validation', () => {
  const workflow: unknown = Bun.YAML.parse(readFileSync('.github/workflows/scripts-ci.yml', 'utf8'))
  for (const event of ['pull_request', 'push']) {
    const paths = property(property(property(workflow, 'on'), event), 'paths')
    if (!Array.isArray(paths)) throw new Error('Missing scripts CI trigger paths')
    for (const file of [
      'packages/scripts/src/ci/affected-inputs.ts',
      '.github/actions/affected-inputs/action.yml',
      '.github/ci/root-script-map.yml',
    ]) {
      expect(paths.some((pattern) => matchesGlob(file, text(pattern)))).toBe(true)
    }
  }
})

test.each(['orbit-salvage', 'ricochet-rush'])('%s does not rebuild for unrelated impact-map edits', (name) => {
  const workflow: unknown = Bun.YAML.parse(readFileSync(`.github/workflows/${name}-ci.yml`, 'utf8'))
  for (const event of ['pull_request', 'push']) {
    const paths = property(property(property(workflow, 'on'), event), 'paths')
    if (!Array.isArray(paths)) throw new Error('Missing game CI trigger paths')
    expect(paths.some((pattern) => matchesGlob('.github/ci/impact-map.yml', text(pattern)))).toBe(false)
    expect(paths.some((pattern) => matchesGlob(`apps/${name}/project.godot`, text(pattern)))).toBe(true)
  }
})

test('Tengri runtime and publisher changes schedule desktop images on main only', () => {
  const workflow: unknown = Bun.YAML.parse(readFileSync('.github/workflows/product-nix-images.yml', 'utf8'))
  const steps = property(property(property(workflow, 'jobs'), 'changes'), 'steps')
  if (!Array.isArray(steps)) throw new Error('Missing planner steps')
  const inputs = property(
    steps.find((step) => property(step, 'id') === 'filter'),
    'with',
  )
  const configured = parseTargets(
    text(property(inputs, 'workspaces')),
    text(property(inputs, 'filters')),
    '',
    'pull_request',
  )
  const workspaces = Object.fromEntries(
    Object.values(configured)
      .flatMap((target) => target.workspaces)
      .map((path) => [path, { name: path || 'root' }]),
  )
  const lock = { ...before, workspaces: { ...workspaces, ...before.workspaces } }
  for (const source of ['services/tengri/src/slot/vmm.rs', 'services/tengri/network.sh', tengriPublisherPath]) {
    for (const event of ['pull_request', 'push']) {
      const paths = property(property(property(workflow, 'on'), event), 'paths')
      if (!Array.isArray(paths)) throw new Error('Missing image trigger paths')
      expect(paths.some((pattern) => matchesGlob(source, text(pattern)))).toBe(event === 'push')
    }
    expect(selectAffectedInputs([source], configured, lock, lock)).toEqual({
      proompteng: true,
      app: false,
      synthesis: false,
      docs: false,
      app_dependencies: false,
    })
  }
})

test('Tengri frontend PRs skip native images while main publishes coordinated releases', () => {
  const workflow: unknown = Bun.YAML.parse(readFileSync(tengriPublisherPath, 'utf8'))
  const ofz: unknown = Bun.YAML.parse(readFileSync('.github/workflows/ofz.yaml', 'utf8'))
  const source = 'apps/landing/src/components/tengri/desktop-dock.tsx'
  for (const event of ['pull_request', 'push']) {
    const paths = property(property(property(workflow, 'on'), event), 'paths')
    if (!Array.isArray(paths)) throw new Error('Missing native image trigger paths')
    expect(paths.some((pattern) => matchesGlob(source, text(pattern)))).toBe(event === 'push')
    for (const runtimeSource of ['services/tengri/src/slot/vmm.rs', 'services/nanoagent/internal/service/service.go']) {
      expect(paths.some((pattern) => matchesGlob(runtimeSource, text(pattern)))).toBe(true)
    }
    expect(matchesPaths(tengriPublisherPath, paths.map(text))).toBe(event === 'push')
  }
  const ofzPushPaths = property(property(property(ofz, 'on'), 'push'), 'paths')
  if (!Array.isArray(ofzPushPaths)) throw new Error('Missing Ofz push paths')
  expect(matchesPaths(tengriPublisherPath, prServiceTargets().ofz.paths)).toBe(false)
  expect(matchesPaths(tengriPublisherPath, ofzPushPaths.map(text))).toBe(true)
})

test('the shared Warehouse binds desktop and runtime artifacts to the same immutable source', () => {
  const manifests: unknown = Bun.YAML.parse(readFileSync('argocd/applications/kargo/warehouses.yaml', 'utf8'))
  if (!Array.isArray(manifests)) throw new Error('Missing Warehouse manifests')
  const warehouse = manifests.find((manifest) => property(property(manifest, 'metadata'), 'name') === 'ofz')
  const criteria = text(property(property(property(warehouse, 'spec'), 'freightCreationCriteria'), 'expression'))
  for (const image of ['tengri', 'nanoagent', 'proompteng']) {
    expect(criteria).toContain(
      `imageFrom('registry.ide-newton.ts.net/lab/${image}').Tag == 'kargo-sha-' + imageFrom('registry.ide-newton.ts.net/lab/ofz').Annotations['org.opencontainers.image.revision']`,
    )
  }
})

const imagePlanners = ['signal-publisher-build-push.yml', 'restate-images.yml', 'product-nix-images.yml']
test.each(imagePlanners)('%s skips unrelated work for a Landing-only PR', (filename) => {
  const workflow: unknown = Bun.YAML.parse(readFileSync(`.github/workflows/${filename}`, 'utf8'))
  const steps = property(property(property(workflow, 'jobs'), 'changes'), 'steps')
  if (!Array.isArray(steps)) throw new Error('Missing planner steps')
  const filter = steps.find((step) => property(step, 'id') === 'filter')
  expect(property(filter, 'uses')).toBe('./.github/actions/affected-inputs')
  const inputs = property(filter, 'with')
  const configured = parseTargets(
    text(property(inputs, 'workspaces')),
    text(property(inputs, 'filters') ?? '{}'),
    text(property(inputs, 'workflow') ?? ''),
    'pull_request',
  )
  const workspaces = Object.fromEntries(
    Object.values(configured)
      .flatMap((target) => target.workspaces)
      .map((path) => [path, { name: path || 'root' }]),
  )
  const base = { ...before, workspaces: { ...workspaces, ...before.workspaces } }
  const head = { ...after, workspaces: { ...workspaces, ...after.workspaces } }
  const plan = selectAffectedInputs(['bun.lock', 'apps/landing/package.json'], configured, base, head)
  expect(plan).toEqual(Object.fromEntries(Object.keys(configured).map((name) => [name, name === 'proompteng'])))
  expect(selectAffectedInputs(['.github/actions/affected-inputs/action.yml'], configured, base, base)).toEqual(
    Object.fromEntries(Object.keys(configured).map((name) => [name, false])),
  )
  for (const path of [
    'packages/scripts/src/ci/affected-inputs.ts',
    'packages/scripts/src/ci/__tests__/impact-router.test.ts',
    'packages/scripts/src/shared/__tests__/kargo.test.ts',
  ]) {
    expect(selectAffectedInputs([path], configured, base, base)).toEqual(
      Object.fromEntries(Object.keys(configured).map((name) => [name, false])),
    )
  }
  expect(
    selectAffectedInputs(
      ['.github/actions/affected-inputs/action.yml', 'bun.lock', 'apps/landing/package.json'],
      configured,
      base,
      head,
    ),
  ).toEqual(plan)
  expect(selectAffectedInputs(['packages/scripts/src/bumba/build-image.ts'], configured, base, base)).toEqual(
    Object.fromEntries(Object.keys(configured).map((name) => [name, false])),
  )
})

test('CLI compares a PR against the merge base, retains push publication, and writes manual outputs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-inputs-'))
  const script = resolve('packages/scripts/src/ci/affected-inputs.ts')
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const commit = (lock: unknown) => {
    writeFileSync(join(dir, 'bun.lock'), JSON.stringify(lock))
    git('add', '.')
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-m',
      'fixture',
    )
    return git('rev-parse', 'HEAD')
  }
  try {
    git('init', '-b', 'main')
    mkdirSync(join(dir, 'src'))
    writeFileSync(join(dir, 'src/source.ts'), 'export const value = 1\n')
    const initial = commit(before)
    const head = commit(after)
    git('checkout', '-b', 'base', initial)
    const base = commit({ ...before, configVersion: 0 })
    const run = (event: string, baseSha: string, dependencyAwarePush = 'false', headSha = head) => {
      const output = join(dir, '.git', 'test-output')
      writeFileSync(output, '')
      execFileSync(process.execPath, [script], {
        cwd: dir,
        env: {
          ...process.env,
          GITHUB_EVENT_NAME: event,
          BASE_SHA: baseSha,
          HEAD_SHA: headSha,
          INPUT_WORKSPACES: 'bayn: ["", "services/bayn"]\nlanding: ["", "apps/landing"]',
          INPUT_FILTERS: 'bayn: ["bun.lock"]\nlanding: ["bun.lock"]',
          INPUT_ONLY_PATHS: '["tools/**", "docs/**"]',
          INPUT_WORKFLOW: '',
          INPUT_DEPENDENCY_AWARE_PUSH: dependencyAwarePush,
          GITHUB_OUTPUT: output,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const [affected, onlyPaths] = readFileSync(output, 'utf8').trim().split('\n')
      return {
        affected: JSON.parse(text(affected).slice('affected='.length)),
        onlyPaths: text(onlyPaths),
      }
    }
    expect(run('pull_request', base)).toEqual({
      affected: { bayn: false, landing: true },
      onlyPaths: 'only_paths=false',
    })
    expect(run('push', base).affected).toEqual({ bayn: true, landing: true })
    expect(run('push', initial, 'true').affected).toEqual({ bayn: false, landing: true })
    expect(run('push', base, 'true').affected).toEqual({ bayn: true, landing: true })
    expect(() => run('push', '0'.repeat(40), 'true')).toThrow()
    expect(() => run('push', '1'.repeat(40), 'true')).toThrow()
    expect(() => run('push', initial, 'typo')).toThrow()
    expect(run('workflow_dispatch', '')).toEqual({
      affected: { bayn: true, landing: true },
      onlyPaths: 'only_paths=false',
    })
    expect(() => changedRange('pull_request', '', head)).toThrow('valid nonzero')

    git('checkout', '-b', 'offline', initial)
    mkdirSync(join(dir, 'docs'))
    writeFileSync(join(dir, 'docs/notes.md'), '# Offline notes\n')
    const docs = commit(before)
    expect(run('pull_request', base, 'false', docs).onlyPaths).toBe('only_paths=true')
    expect(run('push', initial, 'false', docs).onlyPaths).toBe('only_paths=false')
    expect(run('pull_request', docs, 'false', docs).onlyPaths).toBe('only_paths=false')
    mkdirSync(join(dir, ' docs'))
    writeFileSync(join(dir, ' docs/outside.md'), '# Outside the allowlist\n')
    expect(run('pull_request', base, 'false', commit(before)).onlyPaths).toBe('only_paths=false')
    git('rm', ' docs/outside.md')
    mkdirSync(join(dir, 'tools'))
    git('mv', 'src/source.ts', 'tools/source.ts')
    expect(run('pull_request', base, 'false', commit(before)).onlyPaths).toBe('only_paths=false')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Bayn selects fast checks only for offline PRs and retains full and independent validation', () => {
  const workflow: unknown = Bun.YAML.parse(readFileSync('.github/workflows/bayn-ci.yml', 'utf8'))
  const changes = property(property(workflow, 'jobs'), 'changes')
  const steps = property(changes, 'steps')
  if (!Array.isArray(steps)) throw new Error('Missing Bayn change detection')
  const inputs = property(
    steps.find((step) => property(step, 'id') === 'filter'),
    'with',
  )
  const targets = parseTargets(
    text(property(inputs, 'workspaces')),
    text(property(inputs, 'filters')),
    '',
    'pull_request',
  )
  const lock = Bun.JSONC.parse(readFileSync('bun.lock', 'utf8')) as { workspaces: Record<string, object> }
  const onlyPaths: unknown = Bun.YAML.parse(text(property(inputs, 'only-paths')))
  if (!Array.isArray(onlyPaths)) throw new Error('Missing Bayn fast path allowlist')
  const outputNames = [
    'fast',
    'full',
    'ledger',
    'daily_scorecard',
    'pr_checks',
    'postgres',
    'archive',
    'formal',
    'gepa',
  ]
  const selected = (paths: string[], event = 'pull_request', head = lock, baseSha = '') => {
    const useRange = event === 'pull_request' || (event === 'push' && baseSha !== '')
    const outputs = useRange
      ? {
          affected: JSON.stringify(selectAffectedInputs(paths, targets, lock, head)),
          only_paths: String(event === 'pull_request' && matchesOnlyPaths(paths, onlyPaths.map(text))),
        }
      : {}
    return outputNames.filter((key) => {
      const expression = text(property(property(changes, 'outputs'), key)).replace(/^\s*\$\{\{|\}\}\s*$/g, '')
      return runInNewContext(expression, {
        fromJSON: JSON.parse,
        github: { event_name: event },
        inputs: { base_sha: baseSha },
        steps: { filter: { outputs } },
      })
    })
  }
  const full = ['full', 'ledger', 'pr_checks', 'postgres', 'archive']
  const complete = [...full, 'formal', 'gepa']
  const docs = 'docs/bayn/test-suite-audit-2026-11-27.md'
  const tool = 'services/bayn/tools/research/etf/research-10yr-pure-etf-dual-horizon.ts'
  const verifiedBase = 'a'.repeat(40)
  for (const paths of [
    [docs],
    [tool],
    [docs, tool],
    ['services/bayn/tools/reports/native-arrival/native-arrival-coverage.md'],
  ])
    expect(selected(paths)).toEqual(['fast'])
  for (const event of ['merge_group', 'workflow_dispatch', 'push']) expect(selected([tool], event)).toEqual(complete)

  // Daily-scorecard and manifest-only changes skip trading-only replay/ledger/formal suites on scoped pushes.
  const scorecardServer = 'services/bayn/tools/multi-account-daily-sleeves/restate-daily-sleeves-server.ts'
  const scorecardManifest = 'argocd/applications/bayn/daily-scorecard-worker.yaml'
  const clickhouseIngressManifest = 'argocd/applications/torghut/clickhouse/bayn-daily-scorecard-networkpolicy.yaml'
  expect(selected([scorecardServer])).toEqual(['daily_scorecard', 'pr_checks'])
  expect(selected([scorecardServer, scorecardManifest])).toEqual(['daily_scorecard', 'pr_checks'])
  expect(selected([scorecardServer, scorecardManifest], 'push', lock, verifiedBase)).toEqual([
    'daily_scorecard',
    'pr_checks',
  ])
  expect(selected([scorecardManifest], 'push', lock, verifiedBase)).toEqual(['pr_checks'])
  expect(selected([clickhouseIngressManifest], 'push', lock, verifiedBase)).toEqual(['pr_checks'])
  const workerManifest = 'argocd/applications/bayn/research-worker.yaml'
  expect(selected([workerManifest], 'push', lock, verifiedBase)).toEqual(['pr_checks'])
  expect(selected(['services/bayn/src/execution/controller.ts'], 'push', lock, verifiedBase)).toEqual([
    ...full,
    'formal',
  ])

  const nonBayn = ['services/agents/src/runner/steering.ts', 'packages/otel/src/otlp-transport.ts']
  const sharedPackager = 'nix/images/bun-workspace-service.nix'
  const ledgerDriver = 'services/bayn/tools/ci/test-ledger.ts'
  expect(selected(nonBayn)).toEqual([])
  expect(selected([...nonBayn, sharedPackager])).toEqual(full.filter((key) => key !== 'ledger'))
  expect(selected([sharedPackager, ledgerDriver])).toEqual(full)
  expect(selected([sharedPackager, 'services/bayn/src/execution/controller.ts'])).toEqual([...full, 'formal'])

  for (const path of [
    'services/bayn/src/risk.test.ts',
    'services/bayn/src/http.ts',
    'services/bayn/src/system-assessment/README.md',
    '.github/workflows/common-monorepo.yml',
    '.github/actions/affected-inputs/action.yml',
    'nix/images/bayn.nix',
    'services/bayn/tools/control/compile-frozen-control.ts',
    'services/bayn/tools/ci/test-postgres.ts',
    'services/bayn/tools/ci/test-ledger.ts',
    'services/bayn/tools/operations/retire-broker-polls.integration.test.ts',
    ...baynPostgresTestHelpers.filter((path) => path.startsWith('services/bayn/tools/')),
  ]) {
    expect(selected([path]), path).toEqual(full)
    expect(selected([docs, tool, path]), path).toEqual(full)
  }
  for (const path of ['nix/ci-run-timed.sh', 'apps/landing/src/index.ts', 'bun.lock'])
    expect(selected([docs, path])).toEqual(full)

  for (const path of [
    'services/bayn/src/execution/controller.ts',
    'services/bayn/migrations/20261106-cost-evidence.sql',
    'services/bayn/src/db/risk-clock-rejection.integration.test.ts',
    'services/bayn/src/testing/postgres-template.test-support.ts',
    'services/bayn/package.json',
    'docs/bayn/jev-migration-acceptance-v2.json',
    '.github/workflows/bayn-formal.yml',
    'tsconfig.base.json',
    '.npmrc',
    'bunfig.toml',
    'patches/effect@4.1.4.patch',
  ]) {
    expect(selected([path]), path).toEqual([...full, 'formal'])
    expect(selected([path, '.github/workflows/ofz.yaml', 'argocd/applications/bayn/configmap.yaml']), path).toEqual([
      ...full,
      'formal',
    ])
  }
  for (const path of [
    '.github/workflows/bayn-ci.yml',
    'services/bayn/src/strategy/intraday-momentum/decision-core.ts',
    'services/bayn/src/jev/instructions.ts',
    'package.json',
  ])
    expect(selected([path]), path).toEqual(complete)
  expect(selected(['services/bayn/tools/jev/build-jev-instruction-variant.ts'])).toEqual([...full, 'gepa'])

  for (const path of [
    'services/bayn/formal/Bayn/Reliability.lean',
    'services/bayn/formal/tla/Controller.tla',
    'services/bayn/formal/conformance/economics.test.ts',
  ])
    expect(selected([path])).toEqual(['formal'])
  for (const path of [
    'packages/scripts/src/bayn/verify-egress-proxy-restart.sh',
    'packages/scripts/package.json',
    'argocd/applications/bayn/execution-controller.yaml',
    'argocd/applications/bayn/research-networkpolicy.yaml',
    'argocd/applications/bayn/README.md',
    'argocd/applications/torghut/clickhouse/bayn-sealed-secret.yaml',
  ])
    expect(selected([path]), path).toEqual(['pr_checks'])
  expect(selected(['argocd/applications/bayn/postgres-monitoring.yaml'])).toEqual(['pr_checks', 'postgres'])
  for (const path of [
    'argocd/applications/torghut/clickhouse/schema/historical-datasets.sql',
    'argocd/applications/torghut/clickhouse/schema/intraday-bars.sql',
  ])
    expect(selected([path]), path).toEqual(['archive'])
  for (const path of ['apps/landing/src/index.ts', 'services/bayn/formal/tla/README.md', 'services/dorvud/README.md'])
    expect(selected([path])).toEqual([])
  for (const path of [
    'services/agents/agentctl/cmd/root.go',
    'services/agents/package.json',
    'apps/landing/package.json',
    '.github/workflows/agentctl-release.yml',
    '.github/workflows/ofz.yaml',
    '.github/workflows/pull-request.yml',
    'argocd/applications/torghut/clickhouse/clickhouse-keeper.yaml',
    'argocd/applications/torghut/clickhouse/auto-ontology-networkpolicy.yaml',
    'argocd/applications/torghut/clickhouse/clickhouse-cluster.yaml',
    'argocd/applications/observability/graf-mimir-rules.yaml',
  ])
    expect(selected([path]), path).toEqual([])
  expect(selected([])).toEqual([])
  expect(selected(['services/bayn/gepa/runner.py'])).toEqual(['pr_checks', 'gepa'])

  const changeWorkspace = (workspace: string) => ({
    ...lock,
    workspaces: { ...lock.workspaces, [workspace]: { ...lock.workspaces[workspace], version: '0.0.999' } },
  })
  expect(selected(['bun.lock', 'apps/landing/package.json'], 'pull_request', changeWorkspace('apps/landing'))).toEqual(
    [],
  )
  expect(selected(['bun.lock'], 'pull_request', changeWorkspace('services/bayn'))).toEqual([...full, 'formal'])

  const prTriggerPaths = property(property(property(workflow, 'on'), 'pull_request'), 'paths')
  if (!Array.isArray(prTriggerPaths)) throw new Error('Missing Bayn PR trigger paths')
  const prPatterns = prTriggerPaths.map(text)
  const manifests = Object.keys(lock.workspaces).map((workspace) =>
    workspace ? `${workspace}/package.json` : 'package.json',
  )
  const baynManifestClosure = manifests.filter(
    (manifest) =>
      selectAffectedInputs(
        [manifest],
        { all: { workspaces: ['', 'services/bayn', 'packages/scripts'], paths: [] } },
        lock,
        lock,
      ).all,
  )
  expect(manifests.filter((manifest) => matchesPaths(manifest, prPatterns))).toEqual(baynManifestClosure)
  for (const relevant of [
    docs,
    tool,
    scorecardServer,
    scorecardManifest,
    clickhouseIngressManifest,
    sharedPackager,
    'services/bayn/src/execution/controller.ts',
    'services/bayn/src/system-assessment/README.md',
    'services/bayn/formal/Bayn/Reliability.lean',
    'services/bayn/gepa/runner.py',
    'services/bayn/research/experiments/ledger.jsonl',
    'services/dorvud/websockets/src/main/kotlin/Feed.kt',
    'packages/scripts/src/bayn/verify-egress-proxy-restart.sh',
    'packages/scripts/src/shared/__tests__/bayn-cnpg-contract.test.ts',
    'argocd/applications/bayn/postgres-monitoring.yaml',
    'argocd/applications/torghut/clickhouse/schema/intraday-bars.sql',
    'argocd/applicationsets/product.yaml',
    'bun.lock',
  ]) {
    expect(matchesPaths(relevant, prPatterns), relevant).toBe(true)
  }
  for (const unrelated of [
    'argocd/applications/agents/codex-agentprovider.yaml',
    'docs/alloy-ingester-macos.md',
    'packages/scripts/src/shared/__tests__/macos-alloy-otel-filter.test.ts',
    'services/dorvud/hyperliquid-feed/src/main/kotlin/Feed.kt',
    'services/dorvud/webull-feed/src/main/kotlin/Feed.kt',
    'services/bayn/README.md',
    'services/bayn/formal/tla/README.md',
    'services/torghut/app/main.py',
    'apps/landing/src/app/page.tsx',
    'apps/landing/package.json',
  ]) {
    expect(matchesPaths(unrelated, prPatterns), `pr-paths:${unrelated}`).toBe(false)
    expect(selected([unrelated]), `changes:${unrelated}`).toEqual([])
  }
})

test('Signal Publisher validates its own packaging inputs without publishing PR images', () => {
  const workflow: unknown = Bun.YAML.parse(readFileSync('.github/workflows/signal-publisher-build-push.yml', 'utf8'))
  const prPaths = property(property(property(workflow, 'on'), 'pull_request'), 'paths')
  if (!Array.isArray(prPaths)) throw new Error('Missing signal-publisher PR paths')
  const prPatterns = prPaths.map(text)
  for (const included of [
    'services/signal-publisher/src/main.ts',
    'services/signal-publisher/package.json',
    'nix/images/signal-publisher.nix',
    'nix/images/bun-workspace-service.nix',
    'nix/packages.nix',
    'tsconfig.base.json',
    '.github/workflows/nix-bun-dependency-closure.yml',
    'package.json',
    'bun.lock',
  ]) {
    expect(matchesPaths(included, prPatterns), included).toBe(true)
  }
  for (const excluded of [
    'services/dorvud/websockets/src/main/kotlin/Feed.kt',
    'services/torghut/app/main.py',
    'services/signal-publisher/README.md',
    'argocd/applications/torghut/clickhouse/bayn-sealed-secret.yaml',
    'packages/scripts/src/ci/affected-inputs.ts',
    'apps/landing/package.json',
    'services/bayn/package.json',
  ]) {
    expect(matchesPaths(excluded, prPatterns), excluded).toBe(false)
  }

  const jobs = property(workflow, 'jobs')
  const validation = property(jobs, 'validate-image')
  const publication = property(jobs, 'image')
  expect(property(validation, 'needs')).toBe('dependency-closure')
  expect(property(validation, 'uses')).toBe('./.github/workflows/nix-oci-build-common.yml')
  expect(property(validation, 'secrets')).toBeUndefined()
  expect(property(validation, 'with')).toMatchObject({
    package_attr: 'signal-publisher-image',
    source_revision: '${{ github.event.pull_request.head.sha }}',
    publish_index: false,
  })
  for (const [event, ref, expected] of [
    ['pull_request', 'refs/pull/42/merge', false],
    ['push', 'refs/heads/main', true],
    ['push', 'refs/heads/feature', false],
    ['workflow_dispatch', 'refs/heads/main', true],
  ] as const) {
    const context = { github: { event_name: event, ref } }
    expect(runInNewContext(text(property(validation, 'if')), context)).toBe(event === 'pull_request')
    expect(runInNewContext(text(property(publication, 'if')), context)).toBe(expected)
  }
})

test('Scripts, Auto Ontology, Product Nix, and Relay triggers stay scoped to their workspace and deployment closures', () => {
  const lock = Bun.JSONC.parse(readFileSync('bun.lock', 'utf8')) as { workspaces: Record<string, object> }
  const manifests = Object.keys(lock.workspaces).map((workspace) =>
    workspace ? `${workspace}/package.json` : 'package.json',
  )
  const expectedManifests = (workspaces: readonly string[]) =>
    manifests.filter(
      (manifest) => selectAffectedInputs([manifest], { target: { workspaces, paths: [] } }, lock, lock).target,
    )

  const scriptsWorkflow: unknown = Bun.YAML.parse(readFileSync('.github/workflows/scripts-ci.yml', 'utf8'))
  const scriptsManifests = expectedManifests([
    '',
    'packages/scripts',
    'services/agents',
    'services/bumba',
    'packages/temporal-bun-sdk',
  ])
  for (const event of ['push', 'pull_request']) {
    const paths = property(property(property(scriptsWorkflow, 'on'), event), 'paths')
    if (!Array.isArray(paths)) throw new Error(`Missing scripts-ci ${event} paths`)
    const patterns = paths.map(text)
    expect(manifests.filter((manifest) => matchesPaths(manifest, patterns)).sort()).toEqual(
      [...scriptsManifests, 'services/symphony/package.json'].sort(),
    )
    for (const excluded of [
      'services/bayn/src/execution/controller.ts',
      'services/bayn/package.json',
      'apps/landing/package.json',
    ]) {
      expect(matchesPaths(excluded, patterns), `scripts-ci:${event}:${excluded}`).toBe(false)
    }
    expect(matchesPaths('packages/scripts/src/bayn/verify-research-commands.sh', patterns)).toBe(true)
  }
  const baynCiSource = readFileSync('.github/workflows/bayn-ci.yml', 'utf8')
  expect(baynCiSource).toContain('packages/scripts/src/bayn')
  expect(baynCiSource).toContain('packages/scripts/src/shared/__tests__/bayn-cnpg-contract.test.ts')

  const ontologyWorkflow: unknown = Bun.YAML.parse(readFileSync('.github/workflows/auto-ontology-validate.yml', 'utf8'))
  const ontologyPaths = property(property(property(ontologyWorkflow, 'on'), 'pull_request'), 'paths')
  if (!Array.isArray(ontologyPaths)) throw new Error('Missing auto-ontology PR paths')
  const ontologyPatterns = ontologyPaths.map(text)
  expect(manifests.filter((manifest) => matchesPaths(manifest, ontologyPatterns))).toEqual(
    expectedManifests(['', 'packages/scripts']),
  )
  expect(matchesPaths('services/bayn/migrations/0278_example.ts', ontologyPatterns)).toBe(true)
  expect(matchesPaths('services/bayn/package.json', ontologyPatterns)).toBe(false)
  expect(matchesPaths('apps/landing/package.json', ontologyPatterns)).toBe(false)

  const productWorkflow: unknown = Bun.YAML.parse(readFileSync('.github/workflows/product-nix-images.yml', 'utf8'))
  const productPrPaths = property(property(property(productWorkflow, 'on'), 'pull_request'), 'paths')
  if (!Array.isArray(productPrPaths)) throw new Error('Missing product-nix-images PR paths')
  const productPrPatterns = productPrPaths.map(text)
  expect(manifests.filter((manifest) => matchesPaths(manifest, productPrPatterns))).toEqual(
    expectedManifests(['', 'apps/app', 'packages/design']),
  )
  expect(matchesPaths('apps/landing/package.json', productPrPatterns)).toBe(false)
  expect(matchesPaths('services/bayn/package.json', productPrPatterns)).toBe(false)

  const relayWorkflow: unknown = Bun.YAML.parse(readFileSync('.github/workflows/relay.yml', 'utf8'))
  const relayPushPaths = property(property(property(relayWorkflow, 'on'), 'push'), 'paths')
  if (!Array.isArray(relayPushPaths)) throw new Error('Missing relay push paths')
  expect(matchesPaths('argocd/applicationsets/platform.yaml', relayPushPaths.map(text))).toBe(false)
})

test('the Bayn release gate permits a skipped ledger only when the PR selector does not require it', () => {
  const workflow: unknown = Bun.YAML.parse(readFileSync('.github/workflows/bayn-ci.yml', 'utf8'))
  const jobs = property(workflow, 'jobs')
  const steps = property(property(jobs, 'required'), 'steps')
  if (!Array.isArray(steps)) throw new Error('Missing Bayn release gate')
  const check = text(property(steps[0], 'run'))
  const env = {
    CHANGES_RESULT: 'success',
    FULL_RELEVANT: 'true',
    FAST_RELEVANT: 'false',
    FAST_RESULT: 'skipped',
    DAILY_SCORECARD_RELEVANT: 'false',
    DAILY_SCORECARD_RESULT: 'skipped',
    PR_CHECKS_RELEVANT: 'true',
    PR_CHECKS_RESULT: 'success',
    POSTGRES_RELEVANT: 'true',
    POSTGRES_RESULT: 'success',
    ARCHIVE_RELEVANT: 'true',
    ARCHIVE_RESULT: 'success',
    FORMAL_RELEVANT: 'true',
    FORMAL_RESULT: 'success',
    GEPA_RELEVANT: 'true',
    GEPA_RESULT: 'success',
    RESEARCH_RELEVANT: 'true',
    RESEARCH_RESULT: 'success',
    UNIT_RESULT: 'success',
    MARKET_DATA_REPLAY_RESULT: 'success',
    STREAMING_INTEGRATION_RESULT: 'success',
    REPLAY_EXECUTION_RESULT: 'success',
  }
  for (const [exact, selected, actual, expected] of [
    ['false', 'false', 'skipped', 0],
    ['false', 'true', 'skipped', 1],
    ['true', 'false', 'skipped', 1],
    ['true', 'true', 'failure', 1],
    ['true', 'true', 'success', 0],
  ] as const) {
    const run = Bun.spawnSync(['bash', '-c', check], {
      env: { ...env, EXACT_REVISION: exact, LEDGER_RELEVANT: selected, LEDGER_RESULT: actual },
    })
    expect(run.exitCode, `exact=${exact} selected=${selected} actual=${actual}: ${run.stderr.toString()}`).toBe(
      expected,
    )
  }
})

test('the root PR workflow still routes Bayn manifests to Argo and schema validation', () => {
  const map = loadImpactMap('.github/ci/impact-map.yml')
  expect(selectImpactPlan(['argocd/applications/bayn/execution-controller.yaml'], map).validationTargets).toEqual(
    expect.arrayContaining(['argo-lint', 'kubeconform']),
  )
})

test('Bayn publication still watches runtime rather than test or offline inputs', () => {
  const publication: unknown = Bun.YAML.parse(readFileSync('.github/workflows/bayn-build-push.yml', 'utf8'))
  const paths = property(property(property(publication, 'on'), 'push'), 'paths')
  if (!Array.isArray(paths) || !paths.every((path): path is string => typeof path === 'string'))
    throw new Error('Missing publication paths')
  for (const path of [
    'services/bayn/formal/Bayn/Reliability.lean',
    'services/bayn/formal/tla/Controller.tla',
    'services/bayn/formal/conformance/economics.test.ts',
    'services/bayn/research/experiments/ledger.jsonl',
    'services/bayn/research/experiments/studies/alpha77/evidence-index.json',
    'services/bayn/README.md',
    'services/bayn/tools/README.md',
    'services/bayn/tools/benchmarks/benchmark-forward-performance.md',
    'services/bayn/AGENTS.md',
    'services/bayn/.gitignore',
    'services/bayn/tools/research/etf/research-10yr-pure-etf-dual-horizon.ts',
    'services/bayn/tools/research/sip/research-sip-momentum-data.ts',
    'services/bayn/src/jev/entry-economics.test.ts',
    'services/bayn/src/jev/native.test-support.ts',
    'services/bayn/src/testing/streaming-market-fixture.ts',
    'services/bayn/tools/ci/test-postgres.ts',
    'services/bayn/tools/ci/test-ledger.ts',
    'services/bayn/tools/ci/ci-unit-timings.json',
    'services/bayn/tools/ci/verify-image-metadata.ts',
    'packages/scripts/src/bayn/market-data-replay-ci.test.ts',
    'packages/scripts/src/bayn/verify-research-commands.sh',
  ])
    expect(matchesPaths(path, paths)).toBe(false)
  expect(matchesPaths('services/bayn/src/execution/controller.ts', paths)).toBe(true)
  for (const path of [
    'services/bayn/src/jev/entry-economics.ts',
    'services/bayn/migrations/20261106-cost-evidence.sql',
    'services/bayn/tools/control/compile-frozen-control.ts',
    'services/bayn/tools/jev/record-jev-compiler-dependencies.ts',
    'services/bayn/tools/research/equities/equity-edge-screen.ts',
    'services/bayn/src/research-command.ts',
    'services/bayn/gepa/native.py',
    'services/dorvud/websockets/src/main/kotlin/ai/proompteng/dorvud/ws/BrokerFeedMain.kt',
    'docs/bayn/jev-migration-acceptance-v2.json',
    'services/bayn/package.json',
    'nix/images/bayn.nix',
    'argocd/applications/bayn/configmap.yaml',
    'bun.lock',
  ])
    expect(['services/bayn/README.md', path].some((changed) => matchesPaths(changed, paths))).toBe(true)
})

const verifierPlanners = ['signal-publisher-build-push.yml', 'product-nix-images.yml']
test.each(verifierPlanners)('%s gives shared verifier changes one native App owner', (filename) => {
  const workflow = Bun.YAML.parse(readFileSync(`.github/workflows/${filename}`, 'utf8'))
  const steps = property(property(property(workflow, 'jobs'), 'changes'), 'steps')
  if (!Array.isArray(steps)) throw new Error('Missing planner steps')
  const inputs = property(
    steps.find((step) => property(step, 'id') === 'filter'),
    'with',
  )
  const configured = parseTargets(
    text(property(inputs, 'workspaces')),
    text(property(inputs, 'filters') ?? '{}'),
    text(property(inputs, 'workflow') ?? ''),
    'pull_request',
  )
  const workspaces = Object.fromEntries(
    Object.values(configured)
      .flatMap((target) => target.workspaces)
      .map((path) => [path, { name: path || 'root' }]),
  )
  const lock = { ...before, workspaces: { ...workspaces, ...before.workspaces } }
  const plan = selectAffectedInputs(['nix/check-bun-dependency-closure.sh'], configured, lock, lock)
  expect(Object.keys(plan).filter((name) => plan[name])).toEqual(
    filename === 'product-nix-images.yml' ? ['app_dependencies'] : [],
  )
  expect(
    Object.values(selectAffectedInputs(['nix/images/bun-workspace-service.nix'], configured, lock, lock)).some(Boolean),
  ).toBe(true)
})
