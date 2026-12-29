import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadImpactMap, matchesGlob, selectImpactPlan } from '../impact-router'

const map = loadImpactMap('.github/ci/impact-map.yml')
const rootScriptMap = loadImpactMap('.github/ci/root-script-map.yml')

const yaml = (filename: string) =>
  Bun.YAML.parse(readFileSync(`.github/workflows/${filename}`, 'utf8')) as {
    on: Record<string, unknown>
    concurrency: { group: string }
    jobs: Record<
      string,
      {
        if?: string
        uses?: string
        needs?: string | string[]
        secrets?: string
        env?: Record<string, string>
        outputs?: Record<string, string>
        steps?: {
          id?: string
          if?: string
          run?: string
          uses?: string
          with?: Record<string, unknown>
          env?: Record<string, string>
        }[]
      }
    >
  }

test('the PR planner derives changes locally and sends live paths to kubeconform', () => {
  const { plan, validate } = yaml('pull-request.yml').jobs
  const steps = plan.steps ?? []
  const checkout = steps.findIndex((step) => step.uses?.startsWith('actions/checkout@'))
  expect(steps[checkout]?.with?.['fetch-depth']).toBe(0)
  expect(steps.findIndex((step) => step.id === 'files')).toBeGreaterThan(checkout)
  const source = readFileSync('.github/workflows/pull-request.yml', 'utf8')
  expect(source).not.toContain('/pulls/${PR_NUMBER}/files')
  expect(source).not.toContain('check_changed_files:')
  expect(steps.find((step) => step.id === 'impact')?.env?.CHANGED_FILES).toBe(
    '${{ steps.files.outputs.changed_files }}',
  )
  expect(steps.find((step) => step.id === 'active_files')?.env?.CHANGED_MANIFESTS).toBe(
    '${{ steps.files.outputs.changed_manifests }}',
  )
  expect(plan.outputs?.changed_manifests).toContain('steps.active_files.outputs.changed_manifests')
  expect(validate.env?.CHANGED_MANIFESTS_JSON).toBe('${{ needs.plan.outputs.changed_manifests }}')
  expect(validate.steps?.some((step) => step.run?.includes('<<< "${CHANGED_MANIFESTS_JSON}"'))).toBe(true)
})

test('PR moves select both owners but only surviving paths reach manifest validation', () => {
  const derive = yaml('pull-request.yml').jobs.plan.steps?.find((step) => step.id === 'files')?.run
  if (!derive) throw new Error('Missing PR changed-file step')
  const dir = mkdtempSync(join(tmpdir(), 'ci-merge-'))
  const output = join(dir, 'outputs')
  try {
    const fixture = `
      git init -q -b main
      git config user.name Test
      git config user.email test@example.com
      mkdir -p apps/landing apps/docs services/agents services/torghut argocd
      echo desktop > apps/landing/desktop.ts
      echo agent > services/agents/run.ts
      echo service-code > services/torghut/check.py
      echo service > argocd/old.yaml
      echo job > argocd/deleted.yaml
      git add apps/landing services/agents services/torghut argocd
      git commit -qm initial
      git switch -qc pr
      git mv apps/landing/desktop.ts apps/docs/écran.ts
      git mv services/agents/run.ts apps/docs/run.ts
      git mv services/torghut/check.py apps/docs/check.py
      git mv argocd/old.yaml 'argocd/new name.yaml'
      git rm -q argocd/deleted.yaml
      git commit -qm moves
      git switch -q main
      echo unrelated > base-only.txt
      git add base-only.txt
      git commit -qm unrelated
      git merge -q --no-edit pr
    `
    execFileSync('bash', ['-euc', fixture + derive], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, RUNNER_TEMP: dir, GITHUB_OUTPUT: output },
    })
    const paths = (name: string) => {
      const line = readFileSync(output, 'utf8')
        .split('\n')
        .find((entry) => entry.startsWith(name + '='))
      if (!line) throw new Error(`Missing ${name} output`)
      return readFileSync(line.slice(name.length + 1), 'utf8')
        .split('\n')
        .filter(Boolean)
        .sort()
    }
    const active = ['apps/docs/check.py', 'apps/docs/run.ts', 'apps/docs/écran.ts', 'argocd/new name.yaml']
    expect(paths('changed_manifests')).toEqual(active)
    const plan = selectImpactPlan(paths('changed_files'), map)
    expect(plan.files).toEqual(
      [
        ...active,
        'apps/landing/desktop.ts',
        'services/agents/run.ts',
        'services/torghut/check.py',
        'argocd/old.yaml',
        'argocd/deleted.yaml',
      ].sort(),
    )
    expect(plan.validationTargets).toEqual(['argo-lint', 'docs', 'kubeconform', 'landing'])
    expect(plan.delegatedWorkflows).toEqual(['agents-ci', 'torghut-ci'])
    const run = (workflow: string, job: string, event: string) => {
      const step = yaml(workflow).jobs[job].steps?.find(({ id }) => id === (job === 'plan' ? 'files' : 'filter'))
      if (!step?.run) throw new Error(`Missing changed-file step in ${workflow}`)
      const file = join(dir, `${workflow}-${event}`)
      execFileSync('bash', ['-c', step.run], {
        cwd: dir,
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          RUNNER_TEMP: dir,
          GITHUB_OUTPUT: file,
          EVENT_NAME: event,
          CHANGED_FILES_JSON: event === 'pull_request' ? JSON.stringify(plan.files) : '',
          BASE_SHA: 'HEAD^1',
          HEAD_SHA: 'HEAD',
        },
      })
      return readFileSync(file, 'utf8')
    }
    for (const event of ['pull_request', 'push']) {
      expect(run('torghut-ci.yml', 'changes', event)).toBe('service=true\nmanifests=false\n')
      const agents = run('agents-ci.yml', 'plan', event).trim().slice('path='.length)
      expect(readFileSync(agents, 'utf8').trim().split('\n').sort()).toEqual(plan.files)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('delegated service checks may skip only when the PR did not select them', () => {
  const gate = yaml('pull-request.yml').jobs['ci-pr'].steps?.find((step) => step.env?.DELEGATED)
  if (!gate?.run) throw new Error('Missing validation gate')
  const successes = Object.fromEntries(Object.keys(gate.env ?? {}).map((name) => [name, 'success']))
  for (const [workflow, key] of [
    ['agents-ci', 'AGENTS_RESULT'],
    ['aranzal-ci', 'ARANZAL_RESULT'],
    ['torghut-ci', 'TORGHUT_RESULT'],
  ]) {
    for (const [full, delegated, expected] of [
      ['true', '[]', 1],
      ['false', JSON.stringify([workflow]), 1],
      ['false', '[]', 0],
    ] as const) {
      for (const result of ['success', 'failure', 'cancelled', 'skipped']) {
        const check = Bun.spawnSync(['bash', '-c', gate.run], {
          env: {
            ...successes,
            PATH: process.env.PATH ?? '',
            FULL_VALIDATION: full,
            DELEGATED: delegated,
            [key]: result,
          },
        })
        expect(check.exitCode).toBe(result === 'success' ? 0 : result === 'skipped' ? expected : 1)
      }
    }
  }
})

test('queued revisions require scripts and protobuf validation without sharing a concurrency group', () => {
  const router = yaml('pull-request.yml')
  const gate = router.jobs['ci-pr']
  const step = gate.steps?.find(({ env }) => env?.BUF_RESULT !== undefined)
  const command = step?.run
  if (command === undefined) throw new Error('Queue gate step is missing')
  for (const [job, file, group] of [
    ['buf', 'buf-ci.yml', 'buf-'],
    ['scripts', 'scripts-ci.yml', 'packages-scripts-'],
  ]) {
    const workflow = yaml(file)
    expect(workflow.on).toHaveProperty('workflow_call')
    expect(workflow.on).not.toHaveProperty('merge_group')
    expect(workflow.concurrency.group).toStartWith(group)
    expect(router.jobs[job]).toMatchObject({
      if: "github.event_name == 'merge_group'",
      uses: `./.github/workflows/${file}`,
    })
    expect(router.jobs[job].needs).toBeUndefined()
    expect(gate.needs).toContain(job)
  }

  const run = (full: string, buf: string, scripts: string) =>
    Bun.spawnSync(['bash', '-c', command], {
      env: {
        PATH: process.env.PATH ?? '',
        PLAN_RESULT: 'success',
        VALIDATE_RESULT: 'success',
        VALIDATE_EXPECTED: 'success',
        LANDING_RESULT: 'success',
        LANDING_EXPECTED: 'success',
        AGENTS_RESULT: 'success',
        ARANZAL_RESULT: 'success',
        BAYN_RESULT: 'success',
        OFZ_RESULT: 'success',
        RELAY_RESULT: 'success',
        TENGRI_RESULT: 'success',
        BUF_RESULT: buf,
        SCRIPTS_RESULT: scripts,
        TORGHUT_RESULT: 'success',
        TORGHUT_SCHEMA_RESULT: 'success',
        TORGHUT_NOTEBOOKS_RESULT: 'success',
        QUEUE_SERVICES_RESULT: 'success',
        FULL_VALIDATION: full,
        DELEGATED: '[]',
      },
    }).exitCode
  expect(run('false', 'skipped', 'skipped')).toBe(0)
  expect(run('true', 'success', 'success')).toBe(0)
  for (const result of ['failure', 'cancelled', 'skipped']) {
    expect(run('true', result, 'success')).toBe(1)
    expect(run('true', 'success', result)).toBe(1)
  }
})

test('queued service validation joins the required gate without duplicate or mutually cancelling runs', () => {
  const router = yaml('pull-request.yml')
  const caller = router.jobs['queue-services']
  expect(caller).toMatchObject({
    if: "github.event_name == 'merge_group'",
    uses: './.github/workflows/queue-service-validation.yml',
  })
  expect(caller.secrets).toBeUndefined()
  const gate = router.jobs['ci-pr']
  expect(gate.needs).toContain('queue-services')

  const services = Object.values(yaml('queue-service-validation.yml').jobs)
  expect(services.map(({ uses }) => uses)).toContain('./.github/workflows/agentctl-ci.yml')
  const concurrencyGroups = new Set<string>()
  for (const service of services) {
    expect(service.if).toBeUndefined()
    expect(service.needs).toBeUndefined()
    expect(service.secrets).toBeUndefined()
    const filename = service.uses?.split('/').at(-1)
    if (!filename) throw new Error('Missing service workflow')
    const workflow = yaml(filename)
    expect(workflow.on).toHaveProperty('workflow_call')
    expect(workflow.on).not.toHaveProperty('merge_group')
    const prefix = workflow.concurrency.group.split('${{')[0].toLowerCase()
    expect(prefix).not.toBe('')
    expect(concurrencyGroups.has(prefix)).toBe(false)
    concurrencyGroups.add(prefix)
  }

  const step = gate.steps?.find(({ env }) => env?.QUEUE_SERVICES_RESULT !== undefined)
  if (!step?.run) throw new Error('Queue service result enforcement is missing')
  expect(step.env?.QUEUE_SERVICES_RESULT).toBe('${{ needs.queue-services.result }}')
  const command = step.run
  const run = (full: string, result: string) =>
    Bun.spawnSync(['bash', '-c', command], {
      env: {
        ...Object.fromEntries(Object.keys(step.env ?? {}).map((key) => [key, 'success'])),
        PATH: process.env.PATH ?? '',
        DELEGATED: '[]',
        FULL_VALIDATION: full,
        QUEUE_SERVICES_RESULT: result,
      },
    })
  expect(run('false', 'skipped').exitCode).toBe(0)
  expect(run('true', 'success').exitCode).toBe(0)
  for (const result of ['failure', 'cancelled', 'skipped']) {
    const rejected = run('true', result)
    expect(rejected.exitCode).toBe(1)
    expect(rejected.stderr.toString()).toContain('Queue service validation failed')
  }
})

const prServices = {
  jangar: 'jangar-ci.yml',
  bumba: 'bumba-ci.yml',
  froussard: 'froussard-ci.yml',
  ofz: 'ofz.yaml',
  oirat: 'oirat-ci.yml',
  'signal-publisher': 'signal-publisher-ci.yml',
}
const prJob = (target: string) => (target === 'ofz' ? 'ofz-pr' : target)

test('ci-pr rejects missing decisions and unsuccessful selected PR services', () => {
  const gate = yaml('pull-request.yml').jobs['ci-pr']
  const step = gate.steps?.find(({ env }) => env?.AFFECTED !== undefined)
  if (!step?.run || !step.env?.RESULTS) throw new Error('PR service result enforcement is missing')
  expect(step.if).toBe("github.event_name == 'pull_request'")
  expect(step.env.AFFECTED).toBe('${{ needs.plan.outputs.pr_affected }}')
  const command = step.run
  const jobs = Object.keys(prServices)
  expect(step.env.RESULTS.split('\n').sort()).toEqual(
    jobs.map((job) => `${job}=\${{ needs.${prJob(job)}.result }}`).sort(),
  )
  const run = (target: string, affected: boolean | string | undefined, result: string) =>
    Bun.spawnSync(['bash', '-c', command], {
      env: {
        PATH: process.env.PATH ?? '',
        AFFECTED: JSON.stringify(Object.fromEntries(jobs.map((job) => [job, job === target ? affected : false]))),
        RESULTS: jobs.map((job) => `${job}=${job === target ? result : 'skipped'}`).join('\n'),
      },
    })
  for (const job of jobs) {
    expect(run(job, true, 'success').exitCode).toBe(0)
    expect(run(job, false, 'skipped').exitCode).toBe(0)
    for (const affected of [undefined, 'true']) {
      const missing = run(job, affected, 'skipped')
      expect(missing.exitCode).not.toBe(0)
      expect(missing.stderr.toString()).toContain(`Missing PR impact decision: ${job}`)
    }
    for (const result of ['failure', 'cancelled', 'skipped']) {
      const rejected = run(job, true, result)
      expect(rejected.exitCode).toBe(1)
      expect(rejected.stderr.toString()).toContain(`PR service validation failed: ${job}=${result}`)
    }
    expect(run(job, false, 'success').exitCode).toBe(1)
  }
})

test('PR service calls share the router and do not add a second queue caller', () => {
  const router = yaml('pull-request.yml')
  expect(router.on.pull_request).toBeNull()
  expect(router.on.merge_group).toEqual({ types: ['checks_requested'] })
  const gate = router.jobs['ci-pr']
  expect(gate.if).toBe('${{ always() }}')
  const groups = new Set<string>()
  for (const [id, filename] of Object.entries(prServices)) {
    const service = yaml(filename)
    expect(service.on).toHaveProperty('workflow_call')
    expect(service.on).not.toHaveProperty('pull_request')
    expect(service.on).not.toHaveProperty('merge_group')
    if (id !== 'jangar') {
      const prefix = service.concurrency.group.split('${{')[0].toLowerCase()
      expect(prefix).not.toBe('')
      expect(groups.has(prefix)).toBe(false)
      groups.add(prefix)
    }
    const job = prJob(id)
    expect(router.jobs[job]).toMatchObject({ needs: 'plan', uses: `./.github/workflows/${filename}` })
    expect(router.jobs[job].if).toContain(`.pr_affected || '{}').${id} == true`)
    expect(router.jobs[job].if).toContain("github.event_name == 'pull_request' &&")
    expect(gate.needs).toContain(job)
    if (id === 'bumba' || id === 'froussard' || id === 'oirat') {
      expect(service.on).toHaveProperty('push')
      expect(service.on).toHaveProperty('workflow_dispatch')
      expect(service.jobs.changes.if).toBe("github.event_name != 'pull_request'")
    }
  }
  expect(Object.keys(yaml('jangar-ci.yml').jobs).sort()).toEqual([
    'atlas-search-integration',
    'dependency-closure',
    'lint-and-typecheck',
  ])
  expect(yaml('queue-service-validation.yml').jobs['signal-publisher'].uses).toBe(
    './.github/workflows/signal-publisher-ci.yml',
  )
  expect(router.jobs.ofz).toMatchObject({
    if: "github.event_name == 'merge_group'",
    uses: './.github/workflows/ofz.yaml',
  })
  expect(router.jobs.ofz.needs).toBeUndefined()
  expect(gate.needs).toContain('ofz')
})

describe('root script ownership', () => {
  test.each([
    ['argocd/applications/tengri/network-policies.yaml', ['kube-router']],
    ['scripts/seal-tengri-runtime.ts', ['tengri-secrets']],
    ['scripts/hermes/validate-production.ts', ['hermes']],
    ['argocd/applications/hermes/statefulset.yaml', ['hermes']],
    ['argocd/applications/hermes/network-policy.yaml', ['hermes', 'kube-router']],
    ['scripts/cluster-upgrades/ceph_upgrade_gate.py', ['cluster-upgrades']],
    ['argocd/applications/keycloak/postgres-upgrade-backup.yaml', ['cluster-upgrades']],
    ['argocd/applications/forgejo/upstream-image.json', ['forgejo']],
    ['scripts/jangar/validate-flamingo-hard-migration.ts', ['flamingo']],
    ['argocd/applications/flamingo/deployment.yaml', ['flamingo']],
    ['.github/workflows/pull-request.yml', ['all']],
    ['.github/ci/root-script-map.yml', ['all']],
    ['packages/scripts/src/ci/impact-router.ts', ['all']],
    ['scripts/validate-manifests.sh', ['planner']],
  ])('selects only the suites owning %s', (path, expected) => {
    expect(selectImpactPlan([path], rootScriptMap).validationTargets).toEqual(expected)
    expect(selectImpactPlan([path], map).validationTargets).toContain('root-scripts')
  })

  test('combines owned suites once in deterministic order', () => {
    expect(
      selectImpactPlan(
        ['scripts/seal-tengri-runtime.ts', 'scripts/forgejo/publish_image_test.py', 'scripts/forgejo/publish-image.sh'],
        rootScriptMap,
      ).validationTargets,
    ).toEqual(['forgejo', 'tengri-secrets'])
  })

  test.each(['services/ofz/src/control.rs', 'proto/proompteng/authz/v1/authz.proto'])(
    'keeps Landing consumer validation for %s',
    (path) => expect(selectImpactPlan([path], map).validationTargets).toContain('landing'),
  )
})

describe('impact router', () => {
  test('matches recursive and root-only globs', () => {
    expect(matchesGlob('argocd/applications/jangar/deployment.yaml', 'argocd/**/*.yaml')).toBe(true)
    expect(matchesGlob('argocd/applications/jangar/deployment.yml', 'argocd/**/*.yaml')).toBe(false)
    expect(matchesGlob('services/jangar/src/index.ts', 'services/jangar/**')).toBe(true)
    expect(matchesGlob('services/jangar', 'services/jangar/**')).toBe(true)
    expect(matchesGlob('services/jangar-old/src/index.ts', 'services/jangar/**')).toBe(false)
    expect(matchesGlob('scripts/check.sh', '**/*.sh')).toBe(true)
  })

  test('routes a docs-only change to docs validation', () => {
    const plan = selectImpactPlan(['apps/docs/content/index.mdx'], map)
    expect(plan.validationTargets).toEqual(['docs'])
    expect(plan.delegatedWorkflows).toEqual([])
  })

  test('plans every registered validation for a queued revision without a diff', () => {
    const targets = Object.entries(map.targets)
    expect(selectImpactPlan([], map, true)).toEqual({
      files: [],
      validationTargets: targets
        .filter(([, target]) => target.kind === 'validation')
        .map(([name]) => name)
        .sort(),
      delegatedWorkflows: [
        ...new Set(
          targets.flatMap(([, target]) => (target.kind === 'delegated' && target.workflow ? [target.workflow] : [])),
        ),
      ].sort(),
    })
    expect(selectImpactPlan([], rootScriptMap, true).validationTargets).toContain('all')
  })

  test('rejects a full plan with only the planner fallback', () => {
    expect(() =>
      selectImpactPlan([], { version: 1, targets: { planner: { kind: 'planner', paths: [] } } }, true),
    ).toThrow('Full CI plan has no validation targets')
  })

  test('routes Olden changes to app validation', () => {
    const plan = selectImpactPlan(['apps/olden/src/app.tsx'], map)
    expect(plan.validationTargets).toEqual(['olden'])
    expect(plan.delegatedWorkflows).toEqual([])
  })

  test('routes design package changes through consumer compatibility validation', () => {
    const plan = selectImpactPlan(['packages/design/src/components/ui/button.tsx'], map)
    expect(plan.validationTargets).toEqual(['design', 'landing'])
    expect(plan.delegatedWorkflows).toEqual([])
  })

  test('requires Aranzal checks on its own inputs and the merge queue', () => {
    const router = yaml('pull-request.yml')
    expect(router.jobs.aranzal.uses).toBe('./.github/workflows/aranzal-ci.yml')
    expect(router.jobs['ci-pr'].needs).toContain('aranzal')
    expect(selectImpactPlan([], map, true).delegatedWorkflows).toContain('aranzal-ci')
    for (const file of [
      'services/aranzal/src/main.rs',
      'services/aranzal/Cargo.lock',
      'services/aranzal/python/fit.py',
      'services/aranzal/tests/test_fit.py',
      'services/aranzal/.dockerignore',
      'services/aranzal/Dockerfile',
      'argocd/applications/aranzal/kustomization.yaml',
      '.github/workflows/aranzal-ci.yml',
      '.github/scripts/aranzal-tests.lock',
    ]) {
      expect(selectImpactPlan([file], map).delegatedWorkflows).toContain('aranzal-ci')
    }
    expect(selectImpactPlan(['argocd/applications/kargo/stages.yaml'], map).delegatedWorkflows).not.toContain(
      'aranzal-ci',
    )
  })

  test('routes a Torghut change to Torghut CI only', () => {
    const plan = selectImpactPlan(['services/torghut/src/main.py'], map)
    expect(plan.validationTargets).toEqual(['planner'])
    expect(plan.delegatedWorkflows).toEqual(['torghut-ci'])
  })

  test('schedules Torghut for its own workflow and release files but skips script tests and image workflows', () => {
    for (const file of [
      '.github/workflows/torghut-ci.yml',
      'argocd/applications/torghut-options/ta/flinkdeployment.yaml',
      'packages/scripts/src/torghut/publish.ts',
    ]) {
      expect(selectImpactPlan([file], map).delegatedWorkflows).toContain('torghut-ci')
    }
    for (const file of [
      'packages/scripts/src/torghut/__tests__/helpers.ts',
      'packages/scripts/src/torghut/report.test.ts',
      'packages/scripts/src/torghut/nested/report.test.ts',
      '.github/workflows/torghut-build-push.yaml',
    ]) {
      expect(selectImpactPlan([file], map).delegatedWorkflows).not.toContain('torghut-ci')
    }
  })

  test('routes the shared Codex package to its dedicated validation', () => {
    const plan = selectImpactPlan(['packages/codex/src/app-server.ts'], map)
    expect(plan.validationTargets).toEqual(['planner'])
    expect(plan.delegatedWorkflows).toEqual(['agents-ci', 'codex-ci'])
  })

  test('does not fan Codex tests into Agents runtime validation', () => {
    const plan = selectImpactPlan(['packages/codex/src/app-server.test.ts'], map)
    expect(plan.validationTargets).toEqual(['planner'])
    expect(plan.delegatedWorkflows).toEqual(['codex-ci'])
  })

  test('routes Agents tests to the reusable unit tier', () => {
    const plan = selectImpactPlan(['services/agents/src/server/health.test.ts'], map)
    expect(plan.validationTargets).toEqual(['planner'])
    expect(plan.delegatedWorkflows).toEqual(['agents-ci'])
  })

  test('routes Agents sources directly to Agents CI without extra Jangar inventory validation', () => {
    const sourcePlan = selectImpactPlan(['services/agents/src/server/control-plane-cache.ts'], map)
    expect(sourcePlan.validationTargets).toEqual(['planner'])
    expect(sourcePlan.delegatedWorkflows).toEqual(['agents-ci'])

    const uiPlan = selectImpactPlan(['services/agents/src/app-routes/primitives.tsx'], map)
    expect(uiPlan.validationTargets).toEqual(['planner'])
    expect(uiPlan.delegatedWorkflows).toEqual(['agents-ci'])

    const testPlan = selectImpactPlan(['services/agents/src/server/control-plane-cache.test.ts'], map)
    expect(testPlan.validationTargets).toEqual(['planner'])
    expect(testPlan.delegatedWorkflows).toEqual(['agents-ci'])
  })

  test('routes Agents chart changes to published-image smoke', () => {
    const plan = selectImpactPlan(['charts/agents/templates/deployment.yaml'], map)
    expect(plan.validationTargets).toEqual(['planner'])
    expect(plan.delegatedWorkflows).toEqual(['agents-ci'])
  })

  test('keeps Agents documentation off the ARC workflow', () => {
    const plan = selectImpactPlan(['docs/agents/agentrun-creation-guide.md', 'services/agents/README.md'], map)
    expect(plan.validationTargets).toEqual(['planner'])
    expect(plan.delegatedWorkflows).toEqual([])
  })

  test('runs workflow lint and the reusable Agents contract for Agents workflow changes', () => {
    const plan = selectImpactPlan(['.github/workflows/agents-ci.yml'], map)
    expect(plan.validationTargets).toEqual(['workflow-lint'])
    expect(plan.delegatedWorkflows).toEqual(['agents-ci'])
  })

  test('routes runtime package dependencies through their owning delegated workflows', () => {
    expect(selectImpactPlan(['packages/otel/src/api.ts'], map).delegatedWorkflows).toEqual(['agents-ci', 'otel'])
    expect(selectImpactPlan(['packages/temporal-bun-sdk/src/index.ts'], map).delegatedWorkflows).toEqual([
      'agents-ci',
      'temporal-bun-sdk',
    ])
  })

  test('does not fan agentctl changes into the broader agents workflow', () => {
    const plan = selectImpactPlan(['services/agents/agentctl/src/cli.ts'], map)
    expect(plan.validationTargets).toEqual(['planner'])
    expect(plan.delegatedWorkflows).toEqual(['agentctl-ci'])
  })

  test('routes shared lockfiles once', () => {
    const plan = selectImpactPlan(['bun.lock'], map)
    expect(plan.validationTargets).toEqual(['shared-compat'])
    expect(plan.delegatedWorkflows).toEqual([])
  })

  test('routes Nix lock changes through compatibility, manifest, and Agents image validation', () => {
    const plan = selectImpactPlan(['flake.lock'], map)
    expect(plan.validationTargets).toEqual(['kubeconform', 'shared-compat'])
    expect(plan.delegatedWorkflows).toEqual(['agents-ci'])
  })

  test('routes per-service Nix image changes to compatibility and manifest validation', () => {
    const plan = selectImpactPlan(['nix/images/jangar.nix'], map)
    expect(plan.validationTargets).toEqual(['kubeconform', 'shared-compat'])
    expect(plan.delegatedWorkflows).toEqual([])
  })

  test('routes Agents-owned Nix image changes through compatibility and Agents smoke validation', () => {
    for (const path of [
      'flake.nix',
      'nix/images/agents.nix',
      'nix/images/bun-workspace-service.nix',
      'nix/images/openai-codex-cli.nix',
      'nix/packages.nix',
    ]) {
      const plan = selectImpactPlan([path], map)
      expect(plan.validationTargets).toEqual(['kubeconform', 'shared-compat'])
      expect(plan.delegatedWorkflows).toEqual(['agents-ci'])
    }
  })

  test('routes the shared Nix OCI deploy helper through Agents local-image validation', () => {
    const plan = selectImpactPlan(['packages/scripts/src/shared/nix-oci-deploy.ts'], map)
    expect(plan.validationTargets).toEqual(['planner'])
    expect(plan.delegatedWorkflows).toEqual(['agents-ci', 'scripts-ci'])
  })

  test('routes a package and infrastructure change without duplicate targets', () => {
    const plan = selectImpactPlan(['packages/k8s/src/cli.ts', 'argocd/applications/docs/generated/app.yaml'], map)
    expect(plan.validationTargets).toEqual(['argo-lint', 'cdk8s', 'kubeconform'])
  })

  test('routes Kubernetes YAML to schema validation', () => {
    const plan = selectImpactPlan(['kubernetes/base/deployment.yaml'], map)
    expect(plan.validationTargets).toEqual(['kubeconform'])
  })

  test('validates standalone kubeconform workflow changes through the PR router', () => {
    expect(Object.keys(yaml('kubeconform.yml').on)).toEqual(['push'])
    const plan = selectImpactPlan(['.github/workflows/kubeconform.yml'], map)
    expect(plan.validationTargets).toContain('kubeconform')
  })

  test('routes the Bayn rendered secret-mode regression through schema validation', () => {
    expect(selectImpactPlan(['scripts/test-bayn-secret-file-mode.sh'], map).validationTargets).toContain('kubeconform')
  })

  test.each([
    'services/ofz/test-ha-manifests.sh',
    'services/ofz/tests/ha_manifests.py',
    '.github/workflows/pull-request.yml',
  ])('routes the HA render checker through schema validation: %s', (file) => {
    expect(selectImpactPlan([file], map).validationTargets).toContain('kubeconform')
  })

  test('routes Argo CD application changes through scripts contract tests', () => {
    const plan = selectImpactPlan(['argocd/applications/argocd/overlays/argocd-cm.yaml'], map)
    expect(plan.validationTargets).toEqual(['argo-lint', 'kubeconform'])
    expect(plan.delegatedWorkflows).toEqual(['scripts-ci'])
  })

  test('routes Flink observability and S3A documentation through scripts contract tests', () => {
    const plan = selectImpactPlan(
      ['argocd/applications/observability/cluster-metrics-alloy-config.river', 'docs/torghut/ceph-migration.md'],
      map,
    )
    expect(plan.validationTargets).toEqual(['argo-lint', 'kubeconform', 'root-scripts'])
    expect(plan.delegatedWorkflows).toEqual(['scripts-ci'])
  })

  test('keeps mixed service changes deterministic', () => {
    const plan = selectImpactPlan(['apps/olden/src/app.tsx', 'services/torghut/src/main.py'], map)
    expect(plan.validationTargets).toEqual(['olden'])
    expect(plan.delegatedWorkflows).toEqual(['torghut-ci'])
  })

  test('routes workflow-only changes to actionlint', () => {
    const plan = selectImpactPlan(['.github/workflows/example.yml'], map)
    expect(plan.validationTargets).toEqual(['workflow-lint'])
  })

  test('keeps root script validation separate from packages/scripts CI', () => {
    const plan = selectImpactPlan(['scripts/validate-manifests.sh'], map)
    expect(plan.validationTargets).toEqual(['root-scripts', 'shellcheck'])
    expect(plan.delegatedWorkflows).toEqual([])
  })

  test('routes every Hermes production surface through root script validation', () => {
    const cases = [
      ['argocd/applications/hermes/statefulset.yaml', ['argo-lint', 'kubeconform', 'root-scripts']],
      ['argocd/applications/kargo/stages.yaml', ['argo-lint', 'kubeconform', 'root-scripts']],
      ['argocd/applications/observability/graf-mimir-rules.yaml', ['argo-lint', 'kubeconform', 'root-scripts']],
      [
        'argocd/applications/observability/cluster-metrics-alloy-config.river',
        ['argo-lint', 'kubeconform', 'root-scripts'],
      ],
      [
        'argocd/applications/observability/cluster-metrics-alloy-deployment.yaml',
        ['argo-lint', 'kubeconform', 'root-scripts'],
      ],
      [
        'argocd/applications/observability/kube-state-metrics-values.yaml',
        ['argo-lint', 'kubeconform', 'root-scripts'],
      ],
      ['argocd/applicationsets/platform.yaml', ['argo-lint', 'kubeconform', 'root-scripts']],
      ['docs/runbooks/hermes-production-rollout.md', ['root-scripts']],
      ['.github/ci/impact-map.yml', ['root-scripts', 'workflow-lint']],
      ['.github/workflows/pull-request.yml', ['kubeconform', 'root-scripts', 'workflow-lint']],
      ['.github/workflows/hermes-agent-mirror.yml', ['root-scripts', 'workflow-lint']],
    ] as const

    for (const [file, expectedTargets] of cases) {
      expect(selectImpactPlan([file], map).validationTargets).toEqual(expectedTargets)
    }
  })

  test('always returns a planner target for an unmapped file', () => {
    const plan = selectImpactPlan(['README.md'], map)
    expect(plan.validationTargets).toEqual(['planner'])
  })
})
