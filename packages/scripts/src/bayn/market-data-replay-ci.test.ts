import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import YAML from 'yaml'
import { matchesPaths } from '../ci/affected-inputs'

interface WorkflowJob {
  readonly name?: string
  readonly if?: string
  readonly uses?: string
  readonly needs?: readonly string[] | string
  readonly with?: Record<string, string>
  readonly 'timeout-minutes'?: number
  readonly strategy?: {
    readonly 'fail-fast'?: boolean
    readonly matrix?: { readonly group?: readonly string[]; readonly shard?: readonly number[] }
  }
  readonly steps: readonly {
    readonly id?: string
    readonly 'timeout-minutes'?: number
    readonly 'continue-on-error'?: boolean
    readonly if?: string
    readonly name?: string
    readonly uses?: string
    readonly with?: Record<string, unknown>
    readonly 'working-directory'?: string
    readonly run?: string
    readonly env?: Record<string, string>
  }[]
}
const workflow = YAML.parse(
  readFileSync(join(import.meta.dir, '../../../../.github/workflows/bayn-ci.yml'), 'utf8'),
) as {
  readonly on: Record<string, unknown>
  readonly jobs: Record<string, WorkflowJob>
}
const required = workflow.jobs.required
const replay = workflow.jobs['market-data-replay']
if (required === undefined || replay === undefined) throw new Error('Missing market-data replay release gates')
const gate = required.steps.find((step) => step.name === 'Require every applicable Bayn release check')
if (gate?.run === undefined) throw new Error('Missing executable release gate')
const command = gate.run

test('every shallow Bayn validation checkout is bounded and requires a successful retry after failure', () => {
  const checkout = {
    uses: 'actions/checkout@v5',
    'timeout-minutes': 2,
    env: { GIT_HTTP_LOW_SPEED_LIMIT: '1024', GIT_HTTP_LOW_SPEED_TIME: '60' },
  }
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (name === 'changes' || name === 'required' || job.uses) continue
    const steps = job.steps
    expect(steps.slice(0, 2), name).toEqual([
      { ...checkout, id: 'checkout', 'continue-on-error': true },
      { ...checkout, name: 'Retry checkout', if: "steps.checkout.outcome != 'success'" },
    ])
    expect(
      steps.filter((step) => step.uses === checkout.uses),
      name,
    ).toHaveLength(2)
  }
})

test('the root gate requires the complete Bayn workflow on queued revisions', () => {
  const router = YAML.parse(
    readFileSync(join(import.meta.dir, '../../../../.github/workflows/pull-request.yml'), 'utf8'),
  ) as { readonly jobs: Record<string, WorkflowJob> }
  const bayn = router.jobs.bayn
  expect(bayn?.uses).toBe('./.github/workflows/bayn-ci.yml')
  expect(bayn?.if).toBe("github.event_name == 'merge_group'")
  expect(bayn?.needs).toBeUndefined()
  expect(Object.keys(workflow.on)).toEqual(['pull_request', 'workflow_dispatch', 'workflow_call'])

  const required = router.jobs['ci-pr']
  expect(required?.needs).toContain('bayn')
  const enforcement = required?.steps.find((step) => step.name === 'Enforce selected validation results')
  expect(enforcement?.env?.BAYN_RESULT).toBe('${{ needs.bayn.result }}')
  if (!enforcement?.run) throw new Error('Missing root validation command')
  for (const [full, baynResult, exitCode] of [
    ['false', 'skipped', 0],
    ['true', 'success', 0],
    ['true', 'skipped', 1],
    ['true', 'cancelled', 1],
    ['true', 'failure', 1],
  ] as const) {
    const result = Bun.spawnSync(['bash', '-c', enforcement.run], {
      env: {
        PATH: process.env.PATH ?? '',
        PLAN_RESULT: 'success',
        VALIDATE_RESULT: 'success',
        VALIDATE_EXPECTED: 'success',
        LANDING_RESULT: 'success',
        LANDING_EXPECTED: 'success',
        AGENTS_RESULT: 'success',
        ARANZAL_RESULT: 'success',
        BAYN_RESULT: baynResult,
        OFZ_RESULT: 'success',
        RELAY_RESULT: 'success',
        TENGRI_RESULT: 'success',
        BUF_RESULT: 'success',
        SCRIPTS_RESULT: 'success',
        TORGHUT_RESULT: 'success',
        TORGHUT_SCHEMA_RESULT: 'success',
        TORGHUT_NOTEBOOKS_RESULT: 'success',
        QUEUE_SERVICES_RESULT: 'success',
        FULL_VALIDATION: full,
        DELEGATED: '[]',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(result.exitCode).toBe(exitCode)
  }
})

const successful = {
  PATH: process.env.PATH ?? '',
  EXACT_REVISION: 'false',
  CHANGES_RESULT: 'success',
  FULL_RELEVANT: 'true',
  LEDGER_RELEVANT: 'true',
  FAST_RELEVANT: 'false',
  FAST_RESULT: 'skipped',
  DAILY_SCORECARD_RELEVANT: 'false',
  DAILY_SCORECARD_RESULT: 'skipped',
  PR_CHECKS_RELEVANT: 'true',
  PR_CHECKS_RESULT: 'success',
  POSTGRES_RELEVANT: 'true',
  ARCHIVE_RELEVANT: 'true',
  FORMAL_RELEVANT: 'true',
  FORMAL_RESULT: 'success',
  GEPA_RELEVANT: 'true',
  GEPA_RESULT: 'success',
  RESEARCH_RELEVANT: 'true',
  RESEARCH_RESULT: 'success',
  UNIT_RESULT: 'success',
  ARCHIVE_RESULT: 'success',
  LEDGER_RESULT: 'success',
  POSTGRES_RESULT: 'success',
  MARKET_DATA_REPLAY_RESULT: 'success',
  STREAMING_INTEGRATION_RESULT: 'success',
  REPLAY_EXECUTION_RESULT: 'success',
}
const skippedRuntime = Object.fromEntries(
  [
    'UNIT_RESULT',
    'ARCHIVE_RESULT',
    'LEDGER_RESULT',
    'POSTGRES_RESULT',
    'MARKET_DATA_REPLAY_RESULT',
    'STREAMING_INTEGRATION_RESULT',
    'REPLAY_EXECUTION_RESULT',
  ].map((name) => [name, 'skipped']),
)
const noChecks = {
  ...skippedRuntime,
  FULL_RELEVANT: 'false',
  LEDGER_RELEVANT: 'false',
  PR_CHECKS_RELEVANT: 'false',
  PR_CHECKS_RESULT: 'skipped',
  POSTGRES_RELEVANT: 'false',
  ARCHIVE_RELEVANT: 'false',
  FORMAL_RELEVANT: 'false',
  FORMAL_RESULT: 'skipped',
  GEPA_RELEVANT: 'false',
  GEPA_RESULT: 'skipped',
  RESEARCH_RELEVANT: 'false',
  RESEARCH_RESULT: 'skipped',
}
const run = async (overrides: Record<string, string>) => {
  const child = Bun.spawn(['bash', '-c', command], {
    env: { ...successful, ...overrides },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { exit, stdout, stderr }
}

test('exact-revision callers must select full validation and all specialty suites', async () => {
  expect(gate.env?.EXACT_REVISION).toBe("${{ github.event_name != 'pull_request' && inputs.base_sha == '' }}")
  expect((await run({ EXACT_REVISION: 'true' })).exit).toBe(0)
  for (const flag of ['FULL_RELEVANT', 'LEDGER_RELEVANT', 'FORMAL_RELEVANT', 'GEPA_RELEVANT', 'RESEARCH_RELEVANT']) {
    const failed = await run({ EXACT_REVISION: 'true', [flag]: 'false' })
    expect(failed.exit).toBe(1)
    expect(failed.stderr).toContain(
      'Exact-revision validation requires the full Bayn tier, formal verification, GEPA and Python research.',
    )
  }
})

test('daily-scorecard changes require pr-checks and daily-scorecard-tests without full or fast tiers', async () => {
  const scorecardOnly = {
    ...noChecks,
    PR_CHECKS_RELEVANT: 'true',
    PR_CHECKS_RESULT: 'success',
    DAILY_SCORECARD_RELEVANT: 'true',
    DAILY_SCORECARD_RESULT: 'success',
  }
  expect((await run(scorecardOnly)).exit).toBe(0)
  for (const outcome of ['failure', 'cancelled', 'skipped', '']) {
    const failed = await run({ ...scorecardOnly, DAILY_SCORECARD_RESULT: outcome })
    expect(failed.exit).toBe(1)
    expect(failed.stderr).toContain('DAILY_SCORECARD_RESULT must be success')
  }
  expect((await run({ ...scorecardOnly, PR_CHECKS_RELEVANT: 'false', PR_CHECKS_RESULT: 'skipped' })).exit).toBe(1)
  expect((await run({ ...successful, DAILY_SCORECARD_RELEVANT: 'true', DAILY_SCORECARD_RESULT: 'success' })).exit).toBe(
    1,
  )
  const scorecardJob = workflow.jobs['daily-scorecard-tests']
  expect(scorecardJob?.steps?.some((step) => step.run?.includes('restate-daily-sleeves.test.ts'))).toBe(true)
  expect(scorecardJob?.steps?.some((step) => step.run?.includes('paper-results.test.ts'))).toBe(true)
  expect(scorecardJob?.steps?.some((step) => step.run?.includes('position-gains.test.ts'))).toBe(true)
  expect(scorecardJob?.steps?.some((step) => step.run?.includes('gain-quotes.test.ts'))).toBe(true)
  expect(scorecardJob?.steps?.some((step) => step.run?.includes('-u BAYN_ALPACA_KEY_ID'))).toBe(true)
})

test('the full tier must select every full check and cannot select the fast tier', async () => {
  for (const [flag, value] of [
    ['FAST_RELEVANT', 'true'],
    ['PR_CHECKS_RELEVANT', 'false'],
    ['POSTGRES_RELEVANT', 'false'],
    ['ARCHIVE_RELEVANT', 'false'],
  ] as const) {
    const failed = await run({ [flag]: value })
    expect(failed.exit).toBe(1)
    expect(failed.stderr).toContain('The full Bayn tier must select every full-tier check')
  }
  expect(
    (
      await run({
        FORMAL_RELEVANT: 'false',
        FORMAL_RESULT: 'skipped',
        GEPA_RELEVANT: 'false',
        GEPA_RESULT: 'skipped',
        RESEARCH_RELEVANT: 'false',
        RESEARCH_RESULT: 'skipped',
      })
    ).exit,
  ).toBe(0)
})

test('fast-only changes require successful offline checks under the existing Bayn release gate', async () => {
  expect(required.name).toBe('Bayn release gate')
  expect(required.if).toBe('always()')
  expect(required.needs).toContain('fast-checks')
  expect(gate.env?.FAST_RELEVANT).toBe('${{ needs.changes.outputs.fast }}')
  expect(gate.env?.FAST_RESULT).toBe('${{ needs.fast-checks.result }}')
  const fast = workflow.jobs['fast-checks']
  expect(fast?.needs).toBe('changes')
  expect(fast?.if).toBe("needs.changes.outputs.fast == 'true'")
  expect(fast?.uses).toBe('./.github/workflows/common-monorepo.yml')
  expect(fast?.with).toMatchObject({
    'bun-version': '1.4.3',
    'working-directory': 'services/bayn',
    'lint-command': 'bun run lint',
    'oxlint-command': 'bun run lint:oxlint',
    'oxlint-type-command': 'bun run lint:oxlint:type',
  })
  expect(fast?.with?.['test-command']).toContain('bun run tsc')
  expect(fast?.with?.['test-command']).toContain('bun test ./tools')
  expect(fast?.with?.['test-command']).toContain('--parallel=2')
  expect(fast?.with?.['build-command']).toBeUndefined()
  const applicable = { ...noChecks, FAST_RELEVANT: 'true', FAST_RESULT: 'success' }
  expect((await run(applicable)).exit).toBe(0)
  for (const outcome of ['failure', 'cancelled', 'skipped', '']) {
    const failed = await run({ ...applicable, FAST_RESULT: outcome })
    expect(failed.exit).toBe(1)
    expect(failed.stderr).toContain('FAST_RESULT must be success')
  }
  expect((await run({ ...applicable, FORMAL_RELEVANT: 'true' })).exit).toBe(1)
  expect((await run({ ...applicable, POSTGRES_RESULT: 'failure' })).exit).toBe(1)
})

test('contract-only changes still require successful PR checks', async () => {
  expect(required.needs).toContain('pr-checks')
  expect(workflow.jobs['pr-checks']?.if).toBe("needs.changes.outputs.pr_checks == 'true'")
  expect(gate.env?.PR_CHECKS_RELEVANT).toBe('${{ needs.changes.outputs.pr_checks }}')
  expect(gate.env?.PR_CHECKS_RESULT).toBe('${{ needs.pr-checks.result }}')
  const applicable = { ...noChecks, PR_CHECKS_RELEVANT: 'true', PR_CHECKS_RESULT: 'success' }
  expect((await run(applicable)).exit).toBe(0)
  for (const outcome of ['failure', 'cancelled', 'skipped', '']) {
    const failed = await run({ ...applicable, PR_CHECKS_RESULT: outcome })
    expect(failed.exit).toBe(1)
    expect(failed.stderr).toContain('PR_CHECKS_RESULT must be success')
  }
})

test('native replay cases run in isolated required groups without extending their job budget', () => {
  const ledger = workflow.jobs['ledger-integration']
  expect(ledger?.strategy?.matrix?.group).toEqual([
    'frozen-control',
    'latency-momentum-trading',
    'latency-non-trading-and-inference',
    'backtest',
    'runtime',
  ])
  expect(ledger?.strategy?.['fail-fast']).toBe(false)
  expect(ledger?.['timeout-minutes']).toBe(15)
  expect(
    ledger?.steps.find((step) => step.name === 'Verify replay accounting with PostgreSQL and TigerBeetle')?.run,
  ).toBe('bun run --cwd services/bayn test:ledger ${{ matrix.group }}')
  const startStores = ledger?.steps.find((step) => step.name === 'Start isolated stores for durable replay acceptance')
  expect(startStores?.run).toContain("postgres_image='postgres:18-alpine'")
  expect(startStores?.run).toContain(
    "replay_tb_image='ghcr.io/tigerbeetle/tigerbeetle:0.17.9@sha256:48f623f9c1e9b6cc44d77ca93634595ae99cce3246ded418763eb1a62eee45e9'",
  )
  expect(startStores?.run).toContain('--network host')
  expect(startStores?.run).toContain('--tmpfs /var/lib/postgresql:rw,size=1g')
  expect(startStores?.run).toContain('-c listen_addresses=127.0.0.1')
  expect(startStores?.run).toContain('--addresses="127.0.0.1:${port}"')
  expect(startStores?.run).toContain(
    'if [[ "$LEDGER_GROUP" == runtime || "$LEDGER_GROUP" == latency-non-trading-and-inference ]]; then',
  )
  const stopStores = ledger?.steps.find((step) => step.name === 'Stop isolated replay stores')
  expect(stopStores?.run).toContain('${BAYN_LEDGER_CONTAINER_PREFIX}-pg')
  expect(stopStores?.run).toContain('${BAYN_LEDGER_CONTAINER_PREFIX}-pg-second')
  expect(stopStores?.run).toContain('${BAYN_LEDGER_CONTAINER_PREFIX}-tb')
  expect(stopStores?.run).toContain('${BAYN_LEDGER_CONTAINER_PREFIX}-tb-second')
  expect(stopStores?.run).toContain('/dev/shm/${BAYN_LEDGER_CONTAINER_PREFIX}-')
  const ledgerScript = readFileSync(join(import.meta.dir, '../../../../services/bayn/tools/ci/test-ledger.ts'), 'utf8')
  for (const file of [
    'src/intraday-replay/latency-cli-jev.integration.test.ts',
    'src/intraday-replay/latency-cli-ablation.integration.test.ts',
    'src/intraday-replay/latency-cli-momentum.integration.test.ts',
    'src/intraday-replay/latency-cli-momentum-trading.integration.test.ts',
    'src/intraday-replay/restart.integration.test.ts',
  ])
    expect(ledgerScript).toContain(file)
  expect(required.needs).toContain('ledger-integration')
  expect(gate.env?.LEDGER_RESULT).toBe('${{ needs.ledger-integration.result }}')
})

test.each([
  { script: 'test-market-data-replay.sh', mode: 'kafka', removed: ['a'.repeat(64)] },
  { script: 'test-market-data-replay.sh', mode: 'restate', removed: ['a'.repeat(64), 'b'.repeat(64)] },
  { script: 'test-market-data-replay.sh', mode: 'foreign', removed: [] },
  { script: 'test-streaming-integrations.sh', mode: 'postgres', removed: ['c'.repeat(64)] },
  { script: 'test-streaming-integrations.sh', mode: 'restate', removed: ['c'.repeat(64), 'b'.repeat(64)] },
  { script: 'test-streaming-integrations.sh', mode: 'foreign', removed: [] },
])(
  '$script created-but-failed $mode fixture removes only verified job-owned container IDs',
  async ({ script, mode, removed: expectedRemoved }) => {
    const directory = await mkdtemp(join(tmpdir(), 'bayn-replay-cleanup-'))
    try {
      await writeFile(
        join(directory, 'docker'),
        `#!/usr/bin/env bash
set -eu
command=$1
shift
case "$command" in
  pull|logs|exec) exit 0 ;;
  port) printf '127.0.0.1:15432\\n' ;;
  run)
    name= owner=
    while (( $# > 0 )); do
      case "$1" in
        --name) name=$2; shift 2 ;;
        --label) owner=$(printf '%s' "$2" | cut -d= -f2); shift 2 ;;
        *) shift ;;
      esac
    done
    if [[ "$name" == *-kafka-* ]]; then id=$(printf 'a%.0s' {1..64});
    elif [[ "$name" == *-postgres-* ]]; then id=$(printf 'c%.0s' {1..64});
    else id=$(printf 'b%.0s' {1..64}); fi
    if [[ "$BAYN_FAKE_DOCKER_MODE" == foreign ]]; then owner=another-run; fi
    printf '%s %s\\n' "$id" "$owner" > "$BAYN_FAKE_DOCKER_STATE/$name"
    if [[ "$BAYN_FAKE_DOCKER_MODE" != restate || "$name" == *-restate-* ]]; then exit 125; fi
    printf '%s\\n' "$id"
    ;;
  inspect) cat "$BAYN_FAKE_DOCKER_STATE/\${!#}" ;;
  rm) printf '%s\\n' "\${!#}" >> "$BAYN_FAKE_DOCKER_STATE/removed" ;;
  *) exit 99 ;;
esac
`,
        { mode: 0o755 },
      )
      await writeFile(join(directory, 'removed'), '')
      const root = join(import.meta.dir, '../../../..')
      const child = Bun.spawn(['bash', join(root, 'services/bayn/scripts', script)], {
        cwd: root,
        env: {
          PATH: `${directory}:${process.env.PATH ?? ''}`,
          BAYN_FAKE_DOCKER_STATE: directory,
          BAYN_FAKE_DOCKER_MODE: mode,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [exit, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect({ exit, stdout, stderr }).toEqual({ exit: 125, stdout: '', stderr: '' })
      const removed = (await readFile(join(directory, 'removed'), 'utf8')).trim().split('\n').filter(Boolean)
      expect(removed).toEqual([...expectedRemoved])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
)

test('market-data fixture runs in isolated matrix groups for Bayn changes and participates in the existing release gate', () => {
  expect(replay.needs).toBe('changes')
  expect(replay.strategy?.['fail-fast']).toBe(false)
  expect(replay.strategy?.matrix?.group).toEqual(['session-short', 'session-late', 'controller'])
  expect(replay['timeout-minutes']).toBeLessThanOrEqual(15)

  const controllerStep = replay.steps.find(
    (step) => step.name === 'Verify market-data replay and controller recovery against disposable Kafka and Restate',
  )
  expect(controllerStep?.if).toBe("matrix.group == 'controller'")
  expect(controllerStep?.run).toBe('timeout 8m bash services/bayn/scripts/test-market-data-replay.sh')

  const javaStep = replay.steps.find((step) => step.uses === 'actions/setup-java@v5')
  expect(javaStep?.if).toBe("matrix.group != 'controller'")
  expect(javaStep?.with?.cache).toBe('gradle')
  expect(javaStep?.with?.['cache-dependency-path']).toBe(
    [
      'services/dorvud/**/*.gradle.kts',
      'services/dorvud/gradle/**',
      'services/bayn/scripts/replay-market-feed.sh',
    ].join('\n') + '\n',
  )

  const lateStep = replay.steps.find(
    (step) => step.name === 'Replay late equities session through Dorvud, Flink and BAYN to a simulated fill',
  )
  const shortStep = replay.steps.find(
    (step) => step.name === 'Replay open, veto and guard equities sessions through Dorvud, Flink and BAYN',
  )
  expect(lateStep?.if).toBe("matrix.group == 'session-late'")
  expect(lateStep?.run).toBe('timeout 10m bash services/bayn/scripts/test-market-data-replay.sh --session late')
  expect(shortStep?.if).toBe("matrix.group == 'session-short'")
  expect(shortStep?.run).toBe('timeout 10m bash services/bayn/scripts/test-market-data-replay.sh --session short')

  const sessionGroups = [lateStep, shortStep].map((step) => {
    const match = /--session\s+(\S+)$/.exec(step?.run ?? '')
    return match?.[1] ?? ''
  })
  expect(sessionGroups).toEqual(['late', 'short'])
  const premarket = readFileSync(join(import.meta.dir, '../../../../.github/workflows/bayn-premarket.yml'), 'utf8')
  expect(premarket).toMatch(/bash services\/bayn\/scripts\/test-market-data-replay\.sh --session(?:\s|$)/)

  expect(workflow.jobs['shadow-worker-tests']).toBeUndefined()
  for (const [job, result, selector] of [
    ['gepa', 'GEPA_RESULT', 'gepa'],
    ['research', 'RESEARCH_RESULT', 'research'],
    ['formal-verification', 'FORMAL_RESULT', 'formal'],
    ['daily-scorecard-tests', 'DAILY_SCORECARD_RESULT', 'daily_scorecard'],
    ['unit-tests', 'UNIT_RESULT'],
    ['archive-integration', 'ARCHIVE_RESULT', 'archive'],
    ['ledger-integration', 'LEDGER_RESULT', 'ledger'],
    ['postgres-integration', 'POSTGRES_RESULT', 'postgres'],
    ['market-data-replay', 'MARKET_DATA_REPLAY_RESULT'],
    ['replay-execution-observer', 'REPLAY_EXECUTION_RESULT'],
    ['streaming-integration', 'STREAMING_INTEGRATION_RESULT'],
  ] as const) {
    expect(workflow.jobs[job]?.if).toBe(`needs.changes.outputs.${selector ?? 'full'} == 'true'`)
    expect(required.needs).toContain(job)
    expect(gate.env?.[result]).toBe(`\${{ needs.${job}.result }}`)
  }
  expect(workflow.jobs['postgres-integration']?.strategy?.matrix?.shard).toEqual([1, 2, 3])
  for (const job of ['changes', 'daily-scorecard-tests', 'gepa', 'research', 'required']) {
    expect(workflow.jobs[job]?.['runs-on'], job).toBe('arc-amd64')
  }
})

test.each(
  [
    ['--unknown'],
    ['--session', 'bogus'],
    ['--session', ''],
    ['--session', 'late', 'short'],
    ['--session', 'first', 'open', 'veto', 'missing'],
    ['--session', '--skip-build', 'late'],
    ['late'],
  ].map((args) => ({ args })),
)('test-market-data-replay.sh rejects invalid arguments %j before invoking docker', async ({ args }) => {
  const directory = await mkdtemp(join(tmpdir(), 'bayn-replay-args-'))
  try {
    const marker = join(directory, 'docker-called')
    await writeFile(join(directory, 'docker'), `#!/usr/bin/env bash\ntouch "${marker}"\nexit 99\n`, { mode: 0o755 })
    const root = join(import.meta.dir, '../../../..')
    const child = Bun.spawn(['bash', join(root, 'services/bayn/scripts/test-market-data-replay.sh'), ...args], {
      cwd: root,
      env: { PATH: `${directory}:${process.env.PATH ?? ''}` },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
    expect(exit).toBe(2)
    expect(stderr).toContain('Usage: test-market-data-replay.sh')
    expect(await Bun.file(marker).exists()).toBe(false)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test.each(
  [['bogus'], [''], ['late', 'short'], ['--build-only'], ['--skip-build', 'late'], ['--unknown']].map((args) => ({
    args,
  })),
)('test-session.sh rejects invalid arguments %j', async ({ args }) => {
  const root = join(import.meta.dir, '../../../..')
  const child = Bun.spawn(['bash', join(root, 'services/bayn/scripts/test-session.sh'), ...args], {
    cwd: root,
    env: { PATH: process.env.PATH ?? '' },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
  expect(exit).toBe(2)
  expect(stderr).toContain('Usage: test-session.sh')
})

test('test-session.sh fixed groups partition all five scenarios without duplicates', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bayn-session-groups-'))
  const repo = join(directory, 'repo')
  const scriptsDir = join(repo, 'services/bayn/scripts')
  const binDir = join(directory, 'bin')
  try {
    const root = join(import.meta.dir, '../../../..')
    await mkdir(scriptsDir, { recursive: true })
    await mkdir(binDir, { recursive: true })
    await copyFile(join(root, 'services/bayn/scripts/test-session.sh'), join(scriptsDir, 'test-session.sh'))
    await writeFile(
      join(scriptsDir, 'replay-market-feed.sh'),
      `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == build ]]; then
  echo build >> "$BAYN_REPLAY_DIR/builds"
  mkfifo "$BAYN_REPLAY_DIR/ready"
  exit 0
fi
echo "\${LD_PRELOAD:-none}" >> "$BAYN_REPLAY_DIR/feed-preload"
exec sleep 30
`,
      { mode: 0o755 },
    )
    // Record the sleeper itself so a shell that leaves its child behind fails the test.
    const sleep = Bun.which('sleep')
    if (!sleep) throw new Error('Missing sleep for the producer fixture')
    await writeFile(
      join(binDir, 'sleep'),
      '#!/bin/sh\necho "$$" > "$BAYN_REPLAY_DIR/ready"\nexec "$BAYN_TEST_SLEEP" "$@"\n',
      { mode: 0o755 },
    )
    // The dynamic loader needs a valid shared object on Linux. Build one per fixture.
    const clock = join(directory, 'clock.so')
    const built = Bun.spawnSync(['cc', '-shared', '-fPIC', '-x', 'c', '-', '-o', clock], {
      stdin: Buffer.from('\n'),
    })
    expect(built.exitCode, built.stderr.toString()).toBe(0)
    // BASH_ENV keeps lightweight commands local to the fixture, without spawning a shell for each simulated call.
    const commands = join(directory, 'commands.sh')
    await writeFile(
      commands,
      `cc() {
  while (( $# )) && [[ "$1" != -o ]]; do shift; done
  cp "$BAYN_TEST_CLOCK" "$2"
}
bun() {
  [[ "$1" == build ]]
  while (( $# )) && [[ "$1" != --outfile ]]; do shift; done
  : > "$2"
}
ps() { echo "failure diagnostics" >&2; }
tail() { echo "feed log unavailable" >&2; return 1; }
date() { echo 1797949800; }
timeout() {
  local lead=$(( BAYN_REPLAY_END_MS / 1000 - BAYN_REPLAY_OFFSET_SECONDS - $(date +%s) ))
  echo "$lead:$1" >> "$BAYN_REPLAY_DIR/timing"
  shift
  "$@"
}
node() {
  if [[ "$1" == *session.mjs ]]; then
    [[ -f "$1" && -s "$BAYN_REPLAY_DIR/clock.so" ]]
    [[ "$LD_PRELOAD" == "$BAYN_REPLAY_DIR/clock.so" ]]
    local sleeper
    read -r -t 2 sleeper <> "$BAYN_REPLAY_DIR/ready" || { echo "feed did not start" >&2; return 1; }
    kill -0 "$sleeper"
    echo "$sleeper" >> "$BAYN_REPLAY_DIR/producers"
    echo "\${BAYN_REPLAY_CASE}:\${BAYN_REPLAY_MINUTE}" >> "$BAYN_REPLAY_DIR/scenarios"
    return "$BAYN_TEST_EXIT"
  fi
}
`,
    )
    const gitInit = Bun.spawnSync(['git', 'init', '--quiet', '--initial-branch=main'], { cwd: repo })
    expect(gitInit.exitCode).toBe(0)
    const gitCommit = Bun.spawnSync(
      [
        'git',
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '--no-gpg-sign',
        '--allow-empty',
        '--quiet',
        '-m',
        'init',
      ],
      { cwd: repo },
    )
    expect(gitCommit.exitCode).toBe(0)

    const runGroup = async (label: string, args: readonly string[], exitCode = 0) => {
      const stateDir = join(directory, label)
      await mkdir(stateDir)
      const child = Bun.spawn(['bash', join(scriptsDir, 'test-session.sh'), ...args], {
        cwd: repo,
        env: {
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          BASH_ENV: commands,
          BAYN_REPLAY_DIR: stateDir,
          BAYN_TEST_CLOCK: clock,
          BAYN_TEST_SLEEP: sleep,
          BAYN_TEST_EXIT: String(exitCode),
        },
        stdout: 'ignore',
        stderr: 'pipe',
      })
      const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
      return { label, stateDir, exitCode, exit, stderr }
    }
    const branches = await Promise.all([
      runGroup('default', []),
      runGroup('all', ['all']),
      runGroup('late', ['late']),
      runGroup('short', ['short']),
      runGroup('failure', ['all'], 42),
    ])
    const results: Record<string, string[]> = {}
    for (const { label, stateDir, exitCode, exit, stderr } of branches) {
      expect({ label, exit, stderr }).toEqual({
        label,
        exit: exitCode,
        stderr: exitCode === 0 ? '' : 'failure diagnostics\nfeed log unavailable\n',
      })
      const lines = async (file: string) =>
        (await readFile(join(stateDir, file), 'utf8')).trim().split('\n').filter(Boolean)
      expect(await lines('builds')).toEqual(['build'])
      const scenarios = await lines('scenarios')
      // Cold startup moves earlier. Each process retains exactly 35 seconds after the final bar.
      expect(await lines('timing')).toEqual(scenarios.map((name) => (name === 'late:300' ? '210:245s' : '45:80s')))
      expect(await lines('feed-preload')).toEqual(scenarios.map(() => 'none'))
      const producers = await lines('producers')
      expect(producers).toHaveLength(scenarios.length)
      for (const pid of producers) {
        expect(() => process.kill(Number(pid), 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
      }
      results[label] = scenarios
    }
    expect(results.failure).toEqual(['late:300'])
    expect(results.default).toEqual(['late:300', 'first:0', 'open:1', 'veto:1', 'missing:1'])
    expect(results.all).toEqual(results.default)
    expect(results.late).toEqual(['late:300'])
    expect(results.short).toEqual(['first:0', 'open:1', 'veto:1', 'missing:1'])
    expect([...(results.late ?? []), ...(results.short ?? [])]).toEqual(results.default)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test.each([
  { args: ['--session'], expectedGroup: 'all' },
  { args: ['--session', 'all'], expectedGroup: 'all' },
  { args: ['--session', 'late'], expectedGroup: 'late' },
  { args: ['--session', 'short'], expectedGroup: 'short' },
])(
  'test-market-data-replay.sh $args starts postgres, forwards $expectedGroup, and cleans up owned containers',
  async ({ args, expectedGroup }) => {
    const directory = await mkdtemp(join(tmpdir(), 'bayn-replay-forward-'))
    const repo = join(directory, 'repo')
    const scriptsDir = join(repo, 'services/bayn/scripts')
    const binDir = join(directory, 'bin')
    const stateDir = join(directory, 'state')
    try {
      const root = join(import.meta.dir, '../../../..')
      await mkdir(scriptsDir, { recursive: true })
      await mkdir(join(repo, 'services/bayn/node_modules'), { recursive: true })
      await mkdir(binDir, { recursive: true })
      await mkdir(stateDir, { recursive: true })
      for (const file of ['integration-fixtures.sh', 'test-market-data-replay.sh']) {
        await copyFile(join(root, 'services/bayn/scripts', file), join(scriptsDir, file))
      }
      await writeFile(
        join(scriptsDir, 'test-session.sh'),
        `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" > "$BAYN_FAKE_DOCKER_STATE/forwarded"
printf '%s\\n' "\${BAYN_REPLAY_DIR:-}" > "$BAYN_FAKE_DOCKER_STATE/replay-dir"
`,
        { mode: 0o755 },
      )
      await writeFile(join(binDir, 'curl'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 })
      await writeFile(
        join(binDir, 'docker'),
        `#!/usr/bin/env bash
set -eu
command=$1
shift
case "$command" in
  pull|exec) exit 0 ;;
  logs) echo 'Kafka Server started' ;;
  port) printf '127.0.0.1:15432\\n' ;;
  run)
    name= owner=
    while (( $# > 0 )); do
      case "$1" in
        --name) name=$2; shift 2 ;;
        --label) owner=$(printf '%s' "$2" | cut -d= -f2); shift 2 ;;
        *) shift ;;
      esac
    done
    if [[ "$name" == *-kafka-* ]]; then id=$(printf 'a%.0s' {1..64});
    elif [[ "$name" == *-postgres-* ]]; then
      id=$(printf 'c%.0s' {1..64})
      echo started > "$BAYN_FAKE_DOCKER_STATE/postgres"
    else id=$(printf 'b%.0s' {1..64}); fi
    printf '%s %s\\n' "$id" "$owner" > "$BAYN_FAKE_DOCKER_STATE/$name"
    printf '%s\\n' "$id"
    ;;
  inspect) cat "$BAYN_FAKE_DOCKER_STATE/\${!#}" ;;
  rm) printf '%s\\n' "\${!#}" >> "$BAYN_FAKE_DOCKER_STATE/removed" ;;
  *) exit 99 ;;
esac
`,
        { mode: 0o755 },
      )
      await writeFile(join(stateDir, 'removed'), '')
      const gitInit = Bun.spawnSync(['git', 'init', '--quiet', '--initial-branch=main'], { cwd: repo })
      expect(gitInit.exitCode).toBe(0)

      const child = Bun.spawn(['bash', join(scriptsDir, 'test-market-data-replay.sh'), ...args], {
        cwd: repo,
        env: {
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          BAYN_FAKE_DOCKER_STATE: stateDir,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
      expect({ exit, stderr }).toEqual({ exit: 0, stderr: '' })
      expect((await readFile(join(stateDir, 'postgres'), 'utf8')).trim()).toBe('started')
      expect((await readFile(join(stateDir, 'forwarded'), 'utf8')).trim()).toBe(expectedGroup)
      expect((await readFile(join(stateDir, 'replay-dir'), 'utf8')).trim()).not.toBe('')
      const removed = (await readFile(join(stateDir, 'removed'), 'utf8')).trim().split('\n').filter(Boolean)
      expect(removed).toEqual(['a'.repeat(64), 'c'.repeat(64), 'b'.repeat(64)])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
)

test('replay shell scripts avoid Bash 4+ constructs for macOS /bin/bash compatibility', () => {
  const root = join(import.meta.dir, '../../../..')
  for (const script of ['test-market-data-replay.sh', 'test-session.sh', 'integration-fixtures.sh']) {
    const source = readFileSync(join(root, 'services/bayn/scripts', script), 'utf8')
    expect(source).not.toMatch(/\bdeclare\s+-[Alu]/)
    expect(source).not.toMatch(/\b(?:mapfile|readarray)\b/)
    expect(source).not.toMatch(/\bwait\s+-n\b/)
    expect(source).not.toContain('|&')
  }
})

test.each([
  { mode: 'kafka', removed: ['a'.repeat(64)] },
  { mode: 'restate', removed: ['a'.repeat(64), 'b'.repeat(64)] },
  { mode: 'postgres', removed: ['a'.repeat(64), 'c'.repeat(64), 'b'.repeat(64)] },
  { mode: 'foreign', removed: [] },
])(
  'test-market-data-replay.sh --session late cleans up owned containers on $mode failure',
  async ({ mode, removed: expectedRemoved }) => {
    const directory = await mkdtemp(join(tmpdir(), 'bayn-replay-session-cleanup-'))
    const repo = join(directory, 'repo')
    const scriptsDir = join(repo, 'services/bayn/scripts')
    const binDir = join(directory, 'bin')
    const stateDir = join(directory, 'state')
    try {
      const root = join(import.meta.dir, '../../../..')
      await mkdir(scriptsDir, { recursive: true })
      await mkdir(join(repo, 'services/bayn/node_modules'), { recursive: true })
      await mkdir(binDir, { recursive: true })
      await mkdir(stateDir, { recursive: true })
      for (const file of ['integration-fixtures.sh', 'test-market-data-replay.sh', 'test-session.sh']) {
        await copyFile(join(root, 'services/bayn/scripts', file), join(scriptsDir, file))
      }
      await writeFile(join(binDir, 'curl'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 })
      await writeFile(
        join(binDir, 'docker'),
        `#!/usr/bin/env bash
set -eu
command=$1
shift
case "$command" in
  pull|exec) exit 0 ;;
  logs) echo 'Kafka Server started' ;;
  port) printf '127.0.0.1:15432\\n' ;;
  run)
    name= owner=
    while (( $# > 0 )); do
      case "$1" in
        --name) name=$2; shift 2 ;;
        --label) owner=$(printf '%s' "$2" | cut -d= -f2); shift 2 ;;
        *) shift ;;
      esac
    done
    if [[ "$name" == *-kafka-* ]]; then id=$(printf 'a%.0s' {1..64});
    elif [[ "$name" == *-postgres-* ]]; then id=$(printf 'c%.0s' {1..64});
    else id=$(printf 'b%.0s' {1..64}); fi
    if [[ "$BAYN_FAKE_DOCKER_MODE" == foreign ]]; then owner=another-run; fi
    printf '%s %s\\n' "$id" "$owner" > "$BAYN_FAKE_DOCKER_STATE/$name"
    if [[ "$BAYN_FAKE_DOCKER_MODE" == kafka && "$name" == *-kafka-* ]] ||
       [[ "$BAYN_FAKE_DOCKER_MODE" == foreign && "$name" == *-kafka-* ]] ||
       [[ "$BAYN_FAKE_DOCKER_MODE" == restate && "$name" == *-restate-* ]] ||
       [[ "$BAYN_FAKE_DOCKER_MODE" == postgres && "$name" == *-postgres-* ]]; then
      exit 125
    fi
    printf '%s\\n' "$id"
    ;;
  inspect) cat "$BAYN_FAKE_DOCKER_STATE/\${!#}" ;;
  rm) printf '%s\\n' "\${!#}" >> "$BAYN_FAKE_DOCKER_STATE/removed" ;;
  *) exit 99 ;;
esac
`,
        { mode: 0o755 },
      )
      await writeFile(join(stateDir, 'removed'), '')
      const gitInit = Bun.spawnSync(['git', 'init', '--quiet', '--initial-branch=main'], { cwd: repo })
      expect(gitInit.exitCode).toBe(0)

      const child = Bun.spawn(['bash', join(scriptsDir, 'test-market-data-replay.sh'), '--session', 'late'], {
        cwd: repo,
        env: {
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          BAYN_FAKE_DOCKER_STATE: stateDir,
          BAYN_FAKE_DOCKER_MODE: mode,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
      expect({ exit, stderr }).toEqual({
        exit: 125,
        stderr: 'Kafka Server started\n'.repeat(expectedRemoved.length),
      })
      const removed = (await readFile(join(stateDir, 'removed'), 'utf8')).trim().split('\n').filter(Boolean)
      expect(removed).toEqual([...expectedRemoved])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
)

test.each([
  ['POSTGRES_RELEVANT', 'POSTGRES_RESULT', 'postgres'],
  ['ARCHIVE_RELEVANT', 'ARCHIVE_RESULT', 'archive'],
] as const)('a deployed fixture can require %s independently of runtime shards', async (flag, result, output) => {
  expect(gate.env?.[flag]).toBe(`\${{ needs.changes.outputs.${output} }}`)
  const applicable = { ...noChecks, [flag]: 'true' }
  expect((await run({ ...applicable, [result]: 'success' })).exit).toBe(0)
  for (const outcome of ['failure', 'cancelled', 'skipped', '']) {
    const failed = await run({ ...applicable, [result]: outcome })
    expect(failed.exit).toBe(1)
    expect(failed.stderr).toContain(`${result} must be success`)
  }
})

test('streaming failure suites have an isolated required job in exact-revision validation', () => {
  const streaming = workflow.jobs['streaming-integration']
  expect(streaming?.needs).toBe('changes')
  expect(streaming?.['timeout-minutes']).toBeLessThanOrEqual(15)
  expect(
    streaming?.steps.find((step) => step.name === 'Verify streaming failure boundaries against disposable services')
      ?.run,
  ).toBe('timeout 12m bash services/bayn/scripts/test-streaming-integrations.sh')
  const publication = YAML.parse(
    readFileSync(join(import.meta.dir, '../../../../.github/workflows/bayn-build-push.yml'), 'utf8'),
  ) as {
    readonly jobs: { readonly validation: { readonly uses: string } }
    readonly on: { readonly push: { readonly paths: string[] } }
  }
  expect(publication.jobs.validation.uses).toBe('./.github/workflows/bayn-ci.yml')
  const filters = workflow.jobs.changes?.steps.find((step) => step.uses === './.github/actions/affected-inputs')?.with
    ?.filters
  if (typeof filters !== 'string') throw new Error('Missing Bayn input filters')
  const { full } = YAML.parse(filters) as { full: string[] }
  const driver = 'services/bayn/scripts/test-session.sh'
  expect(matchesPaths(driver, full)).toBe(true)
  expect(replay.if).toBe("needs.changes.outputs.full == 'true'")
  expect(matchesPaths(driver, publication.on.push.paths)).toBe(false)
  expect(matchesPaths('services/bayn/scripts/copy-runtime-dependencies.mjs', publication.on.push.paths)).toBe(true)
  for (const script of [
    'test-streaming-integrations.sh',
    'test_verify_integration_results.py',
    'verify-integration-results.py',
  ])
    expect(publication.on.push.paths).toContain(`!services/bayn/scripts/${script}`)
})

test.each([
  'MARKET_DATA_REPLAY_RESULT',
  'STREAMING_INTEGRATION_RESULT',
  'GEPA_RESULT',
  'RESEARCH_RESULT',
  'UNIT_RESULT',
  'ARCHIVE_RESULT',
  'LEDGER_RESULT',
  'POSTGRES_RESULT',
  'FORMAL_RESULT',
  'REPLAY_EXECUTION_RESULT',
])('a relevant change cannot pass without successful %s', async (resultName) => {
  expect((await run({})).exit).toBe(0)
  for (const outcome of ['failure', 'cancelled', 'skipped', '']) {
    const result = await run({ [resultName]: outcome })
    expect(result.exit).not.toBe(0)
    expect(result.stderr).toContain(`${resultName} must be success`)
  }
})

test('irrelevant changes retain the existing skip policy but detection failures still fail', async () => {
  expect((await run(noChecks)).exit).toBe(0)
  expect((await run({ ...noChecks, CHANGES_RESULT: 'failure' })).exit).not.toBe(0)
  expect((await run({ ...noChecks, PR_CHECKS_RELEVANT: '' })).exit).not.toBe(0)
  expect((await run({ ...noChecks, FAST_RELEVANT: '' })).exit).not.toBe(0)
  expect((await run({ ...noChecks, LEDGER_RESULT: 'failure' })).exit).not.toBe(0)
})

test('GEPA changes require a successful Python result independently of service jobs', async () => {
  const gepa = { ...noChecks, GEPA_RELEVANT: 'true' }
  expect((await run({ ...gepa, GEPA_RESULT: 'success' })).exit).toBe(0)
  expect((await run({ ...gepa, GEPA_RESULT: 'failure' })).exit).toBe(1)
})

test('formal-only changes require a successful proof result independently of service jobs', async () => {
  const formal = { ...noChecks, FORMAL_RELEVANT: 'true' }
  expect((await run({ ...formal, FORMAL_RESULT: 'success' })).exit).toBe(0)
  for (const outcome of ['failure', 'cancelled', 'skipped', '']) {
    const result = await run({ ...formal, FORMAL_RESULT: outcome })
    expect(result.exit).not.toBe(0)
    expect(result.stderr).toContain('FORMAL_RESULT must be success')
  }
})

test('research-only changes require a successful Python research result independently of service jobs', async () => {
  const research = { ...noChecks, RESEARCH_RELEVANT: 'true' }
  expect((await run({ ...research, RESEARCH_RESULT: 'success' })).exit).toBe(0)
  for (const outcome of ['failure', 'cancelled', 'skipped', '']) {
    const result = await run({ ...research, RESEARCH_RESULT: outcome })
    expect(result.exit).not.toBe(0)
    expect(result.stderr).toContain('RESEARCH_RESULT must be success')
  }
})

test('shared image helper changes can skip ledger shards while requiring full runtime checks', async () => {
  expect(gate.env?.LEDGER_RELEVANT).toBe('${{ needs.changes.outputs.ledger }}')
  expect((await run({ LEDGER_RELEVANT: 'false', LEDGER_RESULT: 'skipped' })).exit).toBe(0)
  expect((await run({ ...noChecks, LEDGER_RELEVANT: 'true', LEDGER_RESULT: 'success' })).exit).toBe(1)
})

test('archive-integration isolates its Dorvud Flink Gradle cache from broker-feed validation', () => {
  const archive = workflow.jobs['archive-integration']
  const javaSteps = archive?.steps.filter((step) => step.uses?.startsWith('actions/setup-java@')) ?? []
  expect(javaSteps).toHaveLength(1)
  const javaStep = javaSteps[0]
  expect(javaStep?.uses).toBe('actions/setup-java@v5')
  expect(javaStep?.with?.cache).toBe('gradle')

  const rawDependencyPath = javaStep?.with?.['cache-dependency-path']
  const dependencyPaths =
    typeof rawDependencyPath === 'string' ? rawDependencyPath.trim().split('\n').filter(Boolean) : []
  expect(dependencyPaths).toContain('services/dorvud/technical-analysis-flink/build.gradle.kts')
  expect(dependencyPaths).toContain('services/dorvud/gradle/wrapper/gradle-wrapper.properties')
  expect(dependencyPaths.every((path) => path.startsWith('services/dorvud/') && !path.includes('*'))).toBe(true)
  expect(dependencyPaths.some((path) => path.includes('websockets'))).toBe(false)
  expect(archive?.steps.some((step) => step.uses?.startsWith('actions/cache@'))).toBe(false)

  const buildStep = archive?.steps.find((step) => step.name === 'Build the production Dorvud feature jar')
  expect(buildStep?.['working-directory']).toBe('services/dorvud')
  expect(buildStep?.run).toBe('./gradlew :technical-analysis-flink:uberJar')
})

test('packaged compiler receipt contract test runs under pinned Bun 1.4.2 while preserving Bun 1.4.3 parallel suites', () => {
  const prChecks = workflow.jobs['pr-checks']
  expect(prChecks?.with?.['bun-version']).toBe('1.4.2')
  expect(prChecks?.with?.['build-command']).toContain(
    '(cd services/bayn && bun test tools/jev/compiler-receipt-v6.test.ts)',
  )

  const unitTests = workflow.jobs['unit-tests']
  const bunSetup = unitTests?.steps.find((step) => step.uses === 'oven-sh/setup-bun@v2')
  expect(bunSetup?.with?.['bun-version']).toBe('1.4.3')
  const unitRun = unitTests?.steps.find((step) => step.name === 'Verify isolated unit shard without broker credentials')
  expect(unitRun?.run).toContain('--parallel=3')
  expect(unitRun?.run).toContain("--path-ignore-patterns='tools/jev/compiler-receipt-v6.test.ts'")

  const fastChecks = workflow.jobs['fast-checks']
  expect(fastChecks?.with?.['bun-version']).toBe('1.4.3')
  expect(fastChecks?.with?.['test-command']).toContain("--path-ignore-patterns='tools/jev/compiler-receipt-v6.test.ts'")

  const onlyPathsRaw = workflow.jobs.changes?.steps.find((step) => step.uses === './.github/actions/affected-inputs')
    ?.with?.['only-paths']
  if (typeof onlyPathsRaw !== 'string') throw new Error('Missing Bayn only-paths')
  const onlyPaths = YAML.parse(onlyPathsRaw) as string[]
  expect(matchesPaths('services/bayn/tools/jev/compiler-receipt-v6.test.ts', onlyPaths)).toBe(false)
})
