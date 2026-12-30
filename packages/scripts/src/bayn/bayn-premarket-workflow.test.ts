import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import YAML from 'yaml'
import { matchesPaths } from '../ci/affected-inputs'

interface WorkflowStep {
  readonly name?: string
  readonly uses?: string
  readonly with?: Record<string, unknown>
  readonly env?: Record<string, string>
  readonly run?: string
}

interface WorkflowJob {
  readonly if?: string
  readonly needs?: readonly string[] | string
  readonly permissions?: Record<string, unknown>
  readonly 'runs-on'?: string
  readonly 'timeout-minutes'?: number
  readonly strategy?: {
    readonly 'fail-fast'?: boolean
    readonly matrix?: {
      readonly group?: readonly string[]
    }
  }
  readonly steps: readonly WorkflowStep[]
}

interface WorkflowDocument {
  readonly 'run-name'?: string
  readonly on: {
    readonly schedule?: readonly { readonly cron: string; readonly timezone: string }[]
    readonly workflow_dispatch?: {
      readonly inputs?: {
        readonly mode?: {
          readonly type?: string
          readonly required?: boolean
          readonly default?: string
          readonly options?: readonly string[]
        }
      }
    }
  }
  readonly concurrency?: {
    readonly group?: string
    readonly 'cancel-in-progress'?: boolean
  }
  readonly permissions?: Record<string, unknown>
  readonly env?: Record<string, string>
  readonly jobs: Record<string, WorkflowJob>
}

interface GateContext {
  readonly status: 'success' | 'failure'
  readonly ref: string
  readonly eventName: 'schedule' | 'workflow_dispatch'
  readonly mode: 'preopen' | 'diagnostic'
  readonly preflightResult: 'success' | 'failure' | 'cancelled' | 'skipped'
  readonly replaySessionResult: 'success' | 'failure' | 'cancelled' | 'skipped'
  readonly revision: string
  readonly session: string
  readonly executionReadiness: string
  readonly providerTransport: string
}

const repoRoot = join(import.meta.dir, '../../../..')
const workflowRaw = readFileSync(join(repoRoot, '.github/workflows/bayn-premarket.yml'), 'utf8')
const workflow = YAML.parse(workflowRaw) as WorkflowDocument
const baynCi = YAML.parse(readFileSync(join(repoRoot, '.github/workflows/bayn-ci.yml'), 'utf8')) as WorkflowDocument
const baynBuildPush = YAML.parse(readFileSync(join(repoRoot, '.github/workflows/bayn-build-push.yml'), 'utf8')) as {
  readonly on: { readonly push: { readonly paths: readonly string[] } }
}
const testSessionScript = readFileSync(join(repoRoot, 'services/bayn/scripts/test-session.sh'), 'utf8')

const preflight = workflow.jobs.preflight
const replaySession = workflow.jobs['replay-session']
const replay = workflow.jobs.replay
const diagnosticReplay = workflow.jobs['diagnostic-replay']
if (
  preflight === undefined ||
  replaySession === undefined ||
  replay === undefined ||
  diagnosticReplay === undefined
) {
  throw new Error('Missing expected jobs in bayn-premarket.yml')
}

const replaySessionStep = replaySession.steps.find(
  (step) => step.name === 'Replay deployed BAYN session group with an isolated broker',
)
const replayGateStep = replay.steps.find((step) => step.name === 'Verify full premarket replay completion and deadline')
const diagnosticGateStep = diagnosticReplay.steps.find((step) => step.name === 'Record diagnostic replay completion')
if (
  replaySessionStep?.run === undefined ||
  replayGateStep?.run === undefined ||
  diagnosticGateStep?.run === undefined
) {
  throw new Error('Missing expected replay step scripts in bayn-premarket.yml')
}

const sessionScript = replaySessionStep.run
const gateScript = replayGateStep.run
const diagnosticGateScript = diagnosticGateStep.run

const revision = 'a61cd8cd3fcc8380060d321113101eb97923e975'
const otherRevision = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

const evaluateIfExpression = (expression: string, ctx: GateContext): boolean => {
  type Token =
    | { readonly kind: 'paren'; readonly value: '(' | ')' }
    | { readonly kind: 'op'; readonly value: '&&' | '||' | '==' | '!=' }
    | { readonly kind: 'str'; readonly value: string }
    | { readonly kind: 'call'; readonly value: 'success' | 'failure' }
    | { readonly kind: 'ref'; readonly value: string }

  const tokens: Token[] = []
  let i = 0
  while (i < expression.length) {
    const ch = expression[i]
    if (ch === undefined || /\s/.test(ch)) {
      i += 1
      continue
    }
    if (ch === '(' || ch === ')') {
      tokens.push({ kind: 'paren', value: ch })
      i += 1
      continue
    }
    const two = expression.slice(i, i + 2)
    if (two === '&&' || two === '||' || two === '==' || two === '!=') {
      tokens.push({ kind: 'op', value: two })
      i += 2
      continue
    }
    if (ch === "'") {
      const end = expression.indexOf("'", i + 1)
      if (end === -1) throw new Error(`Unterminated string in expression: ${expression}`)
      tokens.push({ kind: 'str', value: expression.slice(i + 1, end) })
      i = end + 1
      continue
    }
    const rest = expression.slice(i)
    const callMatch = /^(success|failure)\(\)/.exec(rest)
    if (callMatch?.[1] !== undefined) {
      tokens.push({ kind: 'call', value: callMatch[1] === 'success' ? 'success' : 'failure' })
      i += callMatch[0].length
      continue
    }
    const refMatch = /^[a-zA-Z_][a-zA-Z0-9_.-]*/.exec(rest)
    if (refMatch?.[0] !== undefined) {
      tokens.push({ kind: 'ref', value: refMatch[0] })
      i += refMatch[0].length
      continue
    }
    throw new Error(`Unexpected token at index ${i} in expression: ${expression}`)
  }

  const lookup = (name: string): string => {
    switch (name) {
      case 'github.ref':
        return ctx.ref
      case 'github.event_name':
        return ctx.eventName
      case 'inputs.mode':
        return ctx.mode
      case 'needs.preflight.result':
        return ctx.preflightResult
      case 'needs.replay-session.result':
        return ctx.replaySessionResult
      case 'needs.preflight.outputs.revision':
        return ctx.revision
      case 'needs.preflight.outputs.session':
        return ctx.session
      case 'needs.preflight.outputs.execution_readiness':
        return ctx.executionReadiness
      case 'needs.preflight.outputs.provider_transport':
        return ctx.providerTransport
      default:
        throw new Error(`Unknown reference in expression: ${name}`)
    }
  }

  let pos = 0
  const peek = (): Token | undefined => tokens[pos]
  const consume = (): Token => {
    const token = tokens[pos]
    if (token === undefined) throw new Error('Unexpected end of expression')
    pos += 1
    return token
  }

  const parseAtom = (): string | boolean => {
    const token = consume()
    if (token.kind === 'str') return token.value
    if (token.kind === 'ref') return lookup(token.value)
    if (token.kind === 'call') return ctx.status === token.value
    if (token.kind === 'paren' && token.value === '(') {
      const value = parseOr()
      const closing = consume()
      if (closing.kind !== 'paren' || closing.value !== ')') throw new Error('Expected closing parenthesis')
      return value
    }
    throw new Error(`Unexpected token: ${JSON.stringify(token)}`)
  }

  const parseComparison = (): boolean => {
    const left = parseAtom()
    const next = peek()
    if (next?.kind === 'op' && (next.value === '==' || next.value === '!=')) {
      consume()
      const right = parseAtom()
      return next.value === '==' ? left === right : left !== right
    }
    return Boolean(left)
  }

  const parseAnd = (): boolean => {
    let result = parseComparison()
    while (peek()?.kind === 'op' && peek()?.value === '&&') {
      consume()
      const right = parseComparison()
      result = result && right
    }
    return result
  }

  const parseOr = (): boolean => {
    let result = parseAnd()
    while (peek()?.kind === 'op' && peek()?.value === '||') {
      consume()
      const right = parseAnd()
      result = result || right
    }
    return result
  }

  const value = parseOr()
  if (pos !== tokens.length) throw new Error(`Trailing tokens in expression: ${expression}`)
  return value
}

const initTempRepo = async (prefix: string) => {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  const repo = join(dir, 'repo')
  const scriptsDir = join(repo, 'services/bayn/scripts')
  const binDir = join(dir, 'bin')
  const runnerTemp = join(dir, 'temp')
  const summaryPath = join(dir, 'summary.txt')
  await mkdir(scriptsDir, { recursive: true })
  await mkdir(binDir, { recursive: true })
  await mkdir(runnerTemp, { recursive: true })
  await writeFile(summaryPath, '')
  const runGit = (args: readonly string[]) => {
    const res = Bun.spawnSync(['git', ...args], { cwd: repo, stdout: 'pipe', stderr: 'pipe' })
    if (res.exitCode !== 0) {
      throw new Error(`git ${args.join(' ')} failed: ${res.stderr.toString()}`)
    }
  }
  runGit(['init', '--quiet', '--initial-branch=main'])
  runGit(['config', 'user.name', 'Test'])
  runGit(['config', 'user.email', 'test@example.invalid'])
  runGit(['commit', '--no-gpg-sign', '--allow-empty', '--quiet', '-m', 'init'])
  const head = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: repo }).stdout.toString().trim()
  return { dir, repo, scriptsDir, binDir, runnerTemp, summaryPath, head }
}

const extractExpectedScenariosFromTestSession = (): readonly string[] => {
  const matches = [...testSessionScript.matchAll(/^\s*scenario\s+(\w+)\s+\d+\s+/gm)]
  return matches.map((m) => m[1] ?? '').sort()
}

test('premarket workflow splits late and short concurrently with full scenario parity and no partial pass labels', () => {
  expect(workflow['run-name']).toBe("BAYN premarket (${{ inputs.mode || 'preopen' }})")
  expect(workflow.on.schedule).toBeUndefined()
  expect(workflow.concurrency).toEqual({
    group: "bayn-premarket-${{ inputs.mode || 'preopen' }}-${{ github.ref }}",
    'cancel-in-progress': false,
  })
  expect(workflow.permissions).toEqual({ contents: 'read' })
  expect(workflow.on.workflow_dispatch?.inputs?.mode).toMatchObject({
    type: 'choice',
    required: true,
    default: 'preopen',
    options: ['preopen', 'diagnostic'],
  })
  expect(workflow.env?.BAYN_PREMARKET_MODE).toBe('${{ inputs.mode }}')

  expect(replaySession.needs).toBe('preflight')
  expect(replaySession['runs-on']).toBe('ubuntu-latest')
  expect(replaySession['timeout-minutes']).toBe(20)
  expect(replaySession.strategy?.['fail-fast']).toBe(false)
  expect(replaySession.strategy?.matrix?.group).toEqual(['late', 'short'])
  expect(replaySession.permissions).toBeUndefined()
  expect(replaySession.steps[0]?.uses).toBe('actions/checkout@v5')
  expect(replaySession.steps[0]?.with).toMatchObject({
    ref: '${{ needs.preflight.outputs.revision }}',
    'persist-credentials': false,
  })
  expect(sessionScript).toContain('bash services/bayn/scripts/test-market-data-replay.sh --session "$GROUP"')
  for (const label of ['SIMULATED_REPLAY_PASS', 'DIAGNOSTIC_REPLAY_PASS', 'MISSED_PREOPEN_DEADLINE']) {
    expect(sessionScript).not.toContain(label)
  }

  expect(replay.needs).toEqual(['preflight', 'replay-session'])
  expect(replay['runs-on']).toBe('ubuntu-latest')
  expect(replay['timeout-minutes']).toBe(20)
  expect(replay.permissions).toBeUndefined()
  expect(replay.steps[0]?.uses).toBe('actions/checkout@v5')
  expect(replay.steps[0]?.with).toMatchObject({
    ref: '${{ needs.preflight.outputs.revision }}',
    'persist-credentials': false,
  })
  expect(gateScript).not.toContain('DIAGNOSTIC_REPLAY_PASS')

  expect(diagnosticReplay.needs).toEqual(['preflight', 'replay-session'])
  expect(diagnosticReplay['runs-on']).toBe('ubuntu-latest')
  expect(diagnosticReplay['timeout-minutes']).toBe(20)
  expect(diagnosticReplay.permissions).toBeUndefined()
  expect(diagnosticReplay.steps[0]?.uses).toBe('actions/checkout@v5')
  expect(diagnosticReplay.steps[0]?.with).toMatchObject({
    ref: '${{ needs.preflight.outputs.revision }}',
    'persist-credentials': false,
  })
  expect(diagnosticGateScript).not.toContain('SIMULATED_REPLAY_PASS')

  const ciMatrix = baynCi.jobs['market-data-replay']?.strategy?.matrix?.group ?? []
  const ciSessionGroups = ciMatrix
    .filter((group) => group.startsWith('session-'))
    .map((group) => group.replace(/^session-/, ''))
    .sort()
  expect([...(replaySession.strategy?.matrix?.group ?? [])].sort()).toEqual(ciSessionGroups)

  const lateMatch = /late\)\s*expected_scenarios='([^']+)'/.exec(sessionScript)
  const shortMatch = /short\)\s*expected_scenarios='([^']+)'/.exec(sessionScript)
  expect(lateMatch?.[1]).toBeDefined()
  expect(shortMatch?.[1]).toBeDefined()
  const lateExpected = JSON.parse(lateMatch?.[1] ?? '[]') as string[]
  const shortExpected = JSON.parse(shortMatch?.[1] ?? '[]') as string[]
  const combined = [...lateExpected, ...shortExpected]
  expect(new Set(combined).size).toBe(combined.length)
  expect(combined.sort()).toEqual([...extractExpectedScenariosFromTestSession()])
})

test('replay-session, replay, and diagnostic-replay gates enforce preflight truth table and isolate modes', () => {
  const sessionIf = replaySession.if
  const replayIf = replay.if
  const diagnosticIf = diagnosticReplay.if
  if (sessionIf === undefined || replayIf === undefined || diagnosticIf === undefined) {
    throw new Error('Missing if expressions on replay jobs')
  }

  const base: GateContext = {
    status: 'success',
    ref: 'refs/heads/main',
    eventName: 'workflow_dispatch',
    mode: 'preopen',
    preflightResult: 'success',
    replaySessionResult: 'success',
    revision,
    session: '2026-12-29',
    executionReadiness: 'PASS',
    providerTransport: 'PASS',
  }

  const cases: readonly {
    readonly name: string
    readonly ctx: GateContext
    readonly expectSession: boolean
    readonly expectReplay: boolean
    readonly expectDiagnostic: boolean
  }[] = [
    {
      name: 'dispatched preopen PASS on main',
      ctx: base,
      expectSession: true,
      expectReplay: true,
      expectDiagnostic: false,
    },
    {
      name: 'dispatched preopen PASS off main cannot run strict replay',
      ctx: { ...base, ref: 'refs/heads/codex/other' },
      expectSession: true,
      expectReplay: false,
      expectDiagnostic: false,
    },
    {
      name: 'legacy schedule event cannot run strict replay or diagnostic',
      ctx: { ...base, eventName: 'schedule' },
      expectSession: true,
      expectReplay: false,
      expectDiagnostic: false,
    },
    {
      name: 'dispatched diagnostic PASS runs only diagnostic-replay',
      ctx: { ...base, mode: 'diagnostic' },
      expectSession: true,
      expectReplay: false,
      expectDiagnostic: true,
    },
    {
      name: 'dispatched diagnostic PASS off main cannot run diagnostic-replay',
      ctx: { ...base, ref: 'refs/heads/codex/other', mode: 'diagnostic' },
      expectSession: true,
      expectReplay: false,
      expectDiagnostic: false,
    },
    {
      name: 'dispatched diagnostic UNVERIFIED with both replay groups passed',
      ctx: {
        ...base,
        status: 'failure',
        mode: 'diagnostic',
        preflightResult: 'failure',
        providerTransport: 'UNVERIFIED',
      },
      expectSession: true,
      expectReplay: false,
      expectDiagnostic: true,
    },
    {
      name: 'preopen partial replay failure blocks final gate',
      ctx: { ...base, replaySessionResult: 'failure' },
      expectSession: true,
      expectReplay: false,
      expectDiagnostic: false,
    },
    {
      name: 'diagnostic UNVERIFIED partial replay failure blocks final gate',
      ctx: {
        ...base,
        status: 'failure',
        mode: 'diagnostic',
        preflightResult: 'failure',
        replaySessionResult: 'failure',
        providerTransport: 'UNVERIFIED',
      },
      expectSession: true,
      expectReplay: false,
      expectDiagnostic: false,
    },
    {
      name: 'preopen cancelled replay-session blocks final gate',
      ctx: { ...base, replaySessionResult: 'cancelled' },
      expectSession: true,
      expectReplay: false,
      expectDiagnostic: false,
    },
    {
      name: 'preopen skipped replay-session blocks final gate',
      ctx: { ...base, replaySessionResult: 'skipped' },
      expectSession: true,
      expectReplay: false,
      expectDiagnostic: false,
    },
    {
      name: 'diagnostic UNVERIFIED cancelled replay-session blocks final gate',
      ctx: {
        ...base,
        status: 'failure',
        mode: 'diagnostic',
        preflightResult: 'failure',
        replaySessionResult: 'cancelled',
        providerTransport: 'UNVERIFIED',
      },
      expectSession: true,
      expectReplay: false,
      expectDiagnostic: false,
    },
    {
      name: 'preopen failed preflight with UNVERIFIED transport runs nothing',
      ctx: {
        ...base,
        status: 'failure',
        mode: 'preopen',
        preflightResult: 'failure',
        providerTransport: 'UNVERIFIED',
      },
      expectSession: false,
      expectReplay: false,
      expectDiagnostic: false,
    },
    {
      name: 'CLOSED holiday with empty revision and session runs nothing',
      ctx: { ...base, revision: '', session: '' },
      expectSession: false,
      expectReplay: false,
      expectDiagnostic: false,
    },
    {
      name: 'diagnostic failed preflight with execution_readiness FAIL runs nothing',
      ctx: {
        ...base,
        status: 'failure',
        mode: 'diagnostic',
        preflightResult: 'failure',
        executionReadiness: 'FAIL',
        providerTransport: 'UNVERIFIED',
      },
      expectSession: false,
      expectReplay: false,
      expectDiagnostic: false,
    },
    {
      name: 'diagnostic failed preflight with provider_transport FAIL runs nothing',
      ctx: {
        ...base,
        status: 'failure',
        mode: 'diagnostic',
        preflightResult: 'failure',
        providerTransport: 'FAIL',
      },
      expectSession: false,
      expectReplay: false,
      expectDiagnostic: false,
    },
    {
      name: 'diagnostic failed preflight with empty revision runs nothing',
      ctx: {
        ...base,
        status: 'failure',
        mode: 'diagnostic',
        preflightResult: 'failure',
        revision: '',
        providerTransport: 'UNVERIFIED',
      },
      expectSession: false,
      expectReplay: false,
      expectDiagnostic: false,
    },
    {
      name: 'diagnostic failed preflight with empty session runs nothing',
      ctx: {
        ...base,
        status: 'failure',
        mode: 'diagnostic',
        preflightResult: 'failure',
        session: '',
        providerTransport: 'UNVERIFIED',
      },
      expectSession: false,
      expectReplay: false,
      expectDiagnostic: false,
    },
  ]

  for (const tc of cases) {
    expect(evaluateIfExpression(sessionIf, tc.ctx), `${tc.name} (replay-session)`).toBe(tc.expectSession)
    expect(evaluateIfExpression(replayIf, tc.ctx), `${tc.name} (replay)`).toBe(tc.expectReplay)
    expect(evaluateIfExpression(diagnosticIf, tc.ctx), `${tc.name} (diagnostic-replay)`).toBe(tc.expectDiagnostic)
  }
})

test('replay-session step enforces exact revision, group, scenario parity, and never emits completion labels', async () => {
  const fixture = await initTempRepo('bayn-premarket-session-')
  const replayCalledMarker = join(fixture.dir, 'replay-called')
  const stubReplay = async (body: string) => {
    await writeFile(join(fixture.scriptsDir, 'test-market-data-replay.sh'), body, { mode: 0o755 })
  }
  const runSession = async (group: string, expectedRevision: string) => {
    await rm(replayCalledMarker, { force: true })
    await writeFile(fixture.summaryPath, '')
    const child = Bun.spawn(['bash', '-c', sessionScript], {
      cwd: fixture.repo,
      env: {
        ...process.env,
        GROUP: group,
        EXPECTED_REVISION: expectedRevision,
        RUNNER_TEMP: fixture.runnerTemp,
        GITHUB_STEP_SUMMARY: fixture.summaryPath,
        BAYN_REPLAY_CALLED: replayCalledMarker,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    const summary = await readFile(fixture.summaryPath, 'utf8')
    const called = await Bun.file(replayCalledMarker).exists()
    return { exitCode, stdout, stderr, summary, called }
  }

  try {
    await stubReplay(`#!/usr/bin/env bash
set -euo pipefail
touch "$BAYN_REPLAY_CALLED"
echo "Replay fill NVDA BUY 359000000000 atoms, approval remaining ms 8898"
echo '{"scenario":"late","screened":17,"requested":3,"selected":["NVDA"],"fills":2,"flat":true}'
`)
    const latePass = await runSession('late', fixture.head)
    expect(latePass.exitCode).toBe(0)
    expect(latePass.called).toBe(true)
    expect(latePass.summary).toContain('Replay fill NVDA')
    expect(latePass.summary).toContain('"scenario":"late"')
    expect(latePass.summary).not.toContain('strategyEvidence')

    await stubReplay(`#!/usr/bin/env bash
set -euo pipefail
touch "$BAYN_REPLAY_CALLED"
echo '{"scenario":"first","screened":17,"requested":0,"selected":[],"fills":0}'
echo "Replay fill AAPL SELL 359000000000 atoms, approval remaining ms 9742"
echo '{"scenario":"open","screened":17,"requested":4,"selected":["AAPL"],"fills":2,"flat":true}'
echo '{"scenario":"veto","screened":17,"requested":4,"selected":[],"fills":0}'
echo '{"scenario":"missing","screened":17,"requested":4,"selected":[],"fills":0,"rejectedAt":"batch-reproduction"}'
`)
    const shortPass = await runSession('short', fixture.head)
    expect(shortPass.exitCode).toBe(0)
    expect(shortPass.called).toBe(true)
    for (const scenario of ['first', 'open', 'veto', 'missing']) {
      expect(shortPass.summary).toContain(`"scenario":"${scenario}"`)
    }
    expect(shortPass.summary).toContain('Replay fill AAPL')
    expect(shortPass.summary).not.toContain('strategyEvidence')

    const revMismatch = await runSession('late', otherRevision)
    expect(revMismatch.exitCode).toBe(1)
    expect(revMismatch.called).toBe(false)
    expect(revMismatch.stderr).toContain('does not match verified preflight revision')

    for (const badGroup of ['all', 'bogus']) {
      const invalidGroup = await runSession(badGroup, fixture.head)
      expect(invalidGroup.exitCode).toBe(1)
      expect(invalidGroup.called).toBe(false)
      expect(invalidGroup.stderr).toContain('Unexpected session group')
    }

    await stubReplay(`#!/usr/bin/env bash
set -euo pipefail
touch "$BAYN_REPLAY_CALLED"
echo '{"scenario":"first","screened":17}'
echo '{"scenario":"open","screened":17}'
echo '{"scenario":"missing","screened":17}'
`)
    const missingScenario = await runSession('short', fixture.head)
    expect(missingScenario.exitCode).toBe(1)
    expect(missingScenario.stderr).toContain('scenarios mismatch')

    await stubReplay(`#!/usr/bin/env bash
set -euo pipefail
touch "$BAYN_REPLAY_CALLED"
`)
    const emptyLate = await runSession('late', fixture.head)
    expect(emptyLate.exitCode).toBe(1)
    expect(emptyLate.stderr).toContain('scenarios mismatch')

    await stubReplay(`#!/usr/bin/env bash
set -euo pipefail
touch "$BAYN_REPLAY_CALLED"
echo '{"scenario":"first","screened":17}'
echo '{"scenario":"open","screened":17}'
echo '{"scenario":"open","screened":17}'
echo '{"scenario":"veto","screened":17}'
echo '{"scenario":"missing","screened":17}'
`)
    const duplicateScenario = await runSession('short', fixture.head)
    expect(duplicateScenario.exitCode).toBe(1)
    expect(duplicateScenario.stderr).toContain('scenarios mismatch')

    await stubReplay(`#!/usr/bin/env bash
set -euo pipefail
touch "$BAYN_REPLAY_CALLED"
echo '{"scenario":"first","screened":17}'
echo '{"scenario":"open","screened":17}'
echo '{"scenario":"veto","screened":17}'
echo '{"scenario":"missing","screened":17}'
echo '{"scenario":"late","screened":17}'
`)
    const extraScenario = await runSession('short', fixture.head)
    expect(extraScenario.exitCode).toBe(1)
    expect(extraScenario.stderr).toContain('scenarios mismatch')

    await stubReplay(`#!/usr/bin/env bash
set -euo pipefail
touch "$BAYN_REPLAY_CALLED"
exit 42
`)
    const failingReplay = await runSession('late', fixture.head)
    expect(failingReplay.exitCode).toBe(42)
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
})

test('final replay and diagnostic gates enforce revision, mode, provider, and 09:25 ET deadline', async () => {
  const fixture = await initTempRepo('bayn-premarket-gate-')
  const dateBin = Bun.which('gdate') ?? 'date'
  const runScript = async (
    script: string,
    params: {
      readonly mode: 'preopen' | 'diagnostic'
      readonly session: string
      readonly expectedRevision: string
      readonly providerTransport: string
      readonly nowEpochSeconds: number
    },
  ) => {
    await writeFile(fixture.summaryPath, '')
    const child = Bun.spawn(
      [
        'bash',
        '-ec',
        `date() {
  if [[ "$1" == "+%s" ]]; then echo "$NOW"
  else command "${dateBin}" "$@"
  fi
}
${script}`,
      ],
      {
        cwd: fixture.repo,
        env: {
          ...process.env,
          BAYN_PREMARKET_MODE: params.mode,
          SESSION: params.session,
          EXPECTED_REVISION: params.expectedRevision,
          PROVIDER_TRANSPORT: params.providerTransport,
          NOW: String(params.nowEpochSeconds),
          GITHUB_STEP_SUMMARY: fixture.summaryPath,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
    const summaryLines = (await readFile(fixture.summaryPath, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    return { exitCode, stderr, summaryLines }
  }

  try {
    for (const deadline of ['2026-12-22T14:25:00Z', '2026-07-01T13:25:00Z']) {
      const session = deadline.slice(0, 10)
      const deadlineEpoch = Date.parse(deadline) / 1000
      for (const delta of [-1, 0, 1]) {
        const res = await runScript(gateScript, {
          mode: 'preopen',
          session,
          expectedRevision: fixture.head,
          providerTransport: 'PASS',
          nowEpochSeconds: deadlineEpoch + delta,
        })
        if (delta < 0) {
          expect(res.exitCode).toBe(0)
          expect(res.summaryLines).toEqual([{ strategyEvidence: 'SIMULATED_REPLAY_PASS' }])
        } else {
          expect(res.exitCode).toBe(1)
          expect(res.summaryLines).toEqual([{ strategyEvidence: 'MISSED_PREOPEN_DEADLINE' }])
          expect(res.stderr).toContain('MISSED_PREOPEN_DEADLINE')
          expect(res.stderr).not.toContain('SIMULATED_REPLAY_PASS')
        }
      }
    }

    const strictDiagMode = await runScript(gateScript, {
      mode: 'diagnostic',
      session: '2026-12-22',
      expectedRevision: fixture.head,
      providerTransport: 'PASS',
      nowEpochSeconds: Date.parse('2026-12-22T14:20:00Z') / 1000,
    })
    expect(strictDiagMode.exitCode).toBe(1)
    expect(strictDiagMode.summaryLines).toEqual([])
    expect(strictDiagMode.stderr).toContain('Unexpected premarket mode')

    const strictUnverified = await runScript(gateScript, {
      mode: 'preopen',
      session: '2026-12-22',
      expectedRevision: fixture.head,
      providerTransport: 'UNVERIFIED',
      nowEpochSeconds: Date.parse('2026-12-22T14:20:00Z') / 1000,
    })
    expect(strictUnverified.exitCode).toBe(1)
    expect(strictUnverified.summaryLines).toEqual([])
    expect(strictUnverified.stderr).toContain('Provider transport must be PASS')

    const diagPass = await runScript(diagnosticGateScript, {
      mode: 'diagnostic',
      session: '2026-12-29',
      expectedRevision: fixture.head,
      providerTransport: 'PASS',
      nowEpochSeconds: Date.parse('2026-12-29T18:00:00Z') / 1000,
    })
    expect(diagPass.exitCode).toBe(0)
    expect(diagPass.summaryLines).toEqual([{ strategyEvidence: 'DIAGNOSTIC_REPLAY_PASS' }])

    const diagUnverified = await runScript(diagnosticGateScript, {
      mode: 'diagnostic',
      session: '2026-12-29',
      expectedRevision: fixture.head,
      providerTransport: 'UNVERIFIED',
      nowEpochSeconds: Date.parse('2026-12-29T18:00:00Z') / 1000,
    })
    expect(diagUnverified.exitCode).toBe(0)
    expect(diagUnverified.summaryLines).toEqual([
      { providerTransport: 'UNVERIFIED' },
      { strategyEvidence: 'DIAGNOSTIC_REPLAY_PASS' },
    ])

    const revMismatch = await runScript(gateScript, {
      mode: 'preopen',
      session: '2026-12-22',
      expectedRevision: otherRevision,
      providerTransport: 'PASS',
      nowEpochSeconds: Date.parse('2026-12-22T14:20:00Z') / 1000,
    })
    expect(revMismatch.exitCode).toBe(1)
    expect(revMismatch.summaryLines).toEqual([])
    expect(revMismatch.stderr).toContain('does not match verified preflight revision')
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
})

test('bayn_premarket_dispatch CronJob Python unit suite passes', () => {
  const result = Bun.spawnSync(
    [
      'python3',
      '-m',
      'unittest',
      'discover',
      '-s',
      'argocd/applications/observability/ci',
      '-p',
      'test_bayn_premarket_dispatch.py',
    ],
    { cwd: repoRoot, stdout: 'pipe', stderr: 'pipe' },
  )
  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toMatchObject({
    exitCode: 0,
  })
}, 30_000)

test('changed files do not introduce new bayn-build-push release triggers', () => {
  const pushPaths = baynBuildPush.on.push.paths
  for (const path of [
    '.github/workflows/bayn-premarket.yml',
    'argocd/applications/observability/ci/workflows.json',
    'argocd/applications/observability/ci/bayn-premarket-dispatch.yaml',
    'argocd/applications/observability/ci/bayn_premarket_dispatch.py',
    'argocd/applications/observability/ci/test_bayn_premarket_dispatch.py',
    'packages/scripts/src/bayn/bayn-premarket-workflow.test.ts',
  ]) {
    expect(matchesPaths(path, pushPaths), path).toBe(false)
  }
})

test('bayn-readiness.mjs stays self-contained for sparse-checkout without retired shadow hooks', () => {
  const readinessSource = readFileSync(join(repoRoot, 'services/bayn/scripts/bayn-readiness.mjs'), 'utf8')
  const specifiers = [...readinessSource.matchAll(/^\s*import\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"]/gm)].map(
    (match) => match[1] ?? '',
  )
  expect(specifiers.length).toBeGreaterThan(0)
  for (const specifier of specifiers) {
    expect(specifier.startsWith('node:'), specifier).toBe(true)
  }
  expect(preflight.steps[0]?.with?.['sparse-checkout']).toBe('services/bayn/scripts')
  expect(workflowRaw).not.toContain('--shadows')
  expect(readinessSource).not.toContain('--shadows')
})
