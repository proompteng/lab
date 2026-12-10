import { expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect, Redacted, Result, Schema, Sink, Stdio, Stream } from 'effect'

import type { ApplicationPlan } from './application-plan'
import { alpacaSandboxBaseUrl } from './broker/connection'
import { BrokerEnvironment, BrokerProvider } from './broker/identity'
import { makeStrategyProtocolHashResult } from './contracts'
import { BrokerAccess, CapitalAuthorityKind } from './execution/authority'
import {
  makeResearchCapitalActivationRequest,
  makeResearchCapitalPlanHash,
  researchCapitalGrantProof,
} from './execution/configuration'
import {
  Authority,
  KillState,
  makeResearchCapitalGrantGenerationResult,
  type AuthorityState,
  type ResearchCapitalGrantGeneration,
} from './execution/contracts'
import { makeExecutionRiskPolicy } from './execution/risk-policy'
import { canonicalHashV1Result, sha256 } from './hash'
import { ControlStudyOpeningSchema, ControlStudyPlanSchema } from './intraday-replay/control-binding'
import { controlBindingFixture } from './intraday-replay/control-binding.test-support'
import type { ReconciliationPassResult } from './reconciler'
import { config as baseConfig, fixtureRuntime } from './testing/runtime-fixtures'
import {
  controlOpeningUsage,
  parseControlOpeningArgs,
  runControlOpeningCommand,
  type ControlOpeningCommandDependencies,
  type ReadOnlyAuthorityStore,
} from './control-opening-command'

const dummySecrets = {
  alpacaKey: 'alpaca-key-secret-never-emit',
  alpacaSecret: 'alpaca-secret-value-never-emit',
  postgresPassword: 'postgres-password-never-emit',
  clickhousePassword: 'clickhouse-password-never-emit',
} as const

const commandFixture = () => {
  const raw = controlBindingFixture()
  const broker = raw.plan.candidate.broker
  const accountId = broker.accountId
  const policy = Result.getOrThrow(
    makeExecutionRiskPolicy(accountId, fixtureRuntime.definition.parameters.universe, BrokerEnvironment.Sandbox),
  )
  const riskPolicyHash = Result.getOrThrow(canonicalHashV1Result(policy))
  const strategy = {
    ...fixtureRuntime.provenance.strategy,
    protocolHash: Result.getOrThrow(makeStrategyProtocolHashResult(fixtureRuntime.provenance.strategy)),
  }
  const { verification: _verification, ...runtimeBuild } = baseConfig.build
  const activation = {
    sourceRevision: runtimeBuild.sourceRevision,
    imageRepository: runtimeBuild.imageRepository,
    imageDigest: runtimeBuild.imageDigest,
  }
  const requestMaterial = {
    activation,
    strategy,
    broker: { environment: BrokerEnvironment.Sandbox as const, accountId, identityHash: broker.identityHash },
    riskPolicyHash,
    limits: { maxOpenOrders: 0 as const, maxPositions: 0 as const },
  }
  const planHash = Result.getOrThrow(
    makeResearchCapitalPlanHash({ schemaVersion: 'bayn.research-execution-plan.v1', ...requestMaterial }),
  )
  const sealedRequest = Result.getOrThrow(
    makeResearchCapitalActivationRequest({
      schemaVersion: 'bayn.research-execution-mandate.v1',
      grant: { _tag: 'Research', planHash },
      ...requestMaterial,
    }),
  )
  const { schemaVersion: _proofSchema, ...proof } = researchCapitalGrantProof(sealedRequest)
  const makeGeneration = (previousGenerationHash: string): ResearchCapitalGrantGeneration =>
    Result.getOrThrow(
      makeResearchCapitalGrantGenerationResult({
        ...proof,
        schemaVersion: 'bayn.paper-authority-generation.v3',
        maximum: Authority.Execution,
        previousGenerationHash,
        reconciliationId: '2'.repeat(64),
        reconciliationContentHash: '3'.repeat(64),
      }),
    )
  const initialGeneration = makeGeneration('1'.repeat(64))
  const successorGeneration = makeGeneration('2'.repeat(64))
  expect(successorGeneration.generationHash).not.toBe(initialGeneration.generationHash)

  const plan = Result.getOrThrow(
    Schema.decodeUnknownResult(ControlStudyPlanSchema)({
      ...raw.plan,
      candidate: {
        ...raw.plan.candidate,
        requestHash: sealedRequest.requestHash,
        authorityGenerationHash: initialGeneration.generationHash,
        riskPolicy: policy,
      },
      controlTemplate: {
        ...raw.plan.controlTemplate,
        backtest: {
          ...raw.plan.controlTemplate.backtest,
          build: runtimeBuild,
        },
      },
    }),
  )
  const opening = Result.getOrThrow(
    Schema.decodeUnknownResult(ControlStudyOpeningSchema)({
      ...raw.opening,
      requestHash: sealedRequest.requestHash,
      build: runtimeBuild,
      inputs: {
        ...raw.opening.inputs,
        policy,
        authority: {
          ...raw.opening.inputs.authority,
          generationHash: initialGeneration.generationHash,
        },
      },
    }),
  )
  const {
    portfolio,
    reconciliation,
    accountingExact,
    observedAt,
    policy: _policy,
    schemaVersion: _schema,
    ...risk
  } = opening.inputs
  const pass: ReconciliationPassResult = {
    brokerState: portfolio.brokerState,
    riskContext: {
      ...risk,
      tradingDate: '2026-09-04',
      dailyTradedNotionalMicros: opening.dailyTradedNotionalMicros,
    },
    report: {
      reconciliation,
      metrics: {
        brokerPollAgeMs: 0,
        oldestUnknownMutationAgeMs: 0,
        cashDifferenceMicros: '0',
        positionDifferenceMicros: '0',
        equityDifferenceMicros: '0',
        accountingExact,
        discrepancyCount: 0,
      },
    },
  }
  const makeApplication = (buildOverrides: Partial<ApplicationPlan['config']['build']> = {}): ApplicationPlan => ({
    _tag: 'AutonomousService',
    config: {
      ...baseConfig,
      runtimeMode: 'AutonomousService',
      build: { ...baseConfig.build, ...buildOverrides },
      execution: {
        brokerIdentity: broker,
        brokerAccess: BrokerAccess.ReadOnly,
        capitalAuthority: { _tag: CapitalAuthorityKind.None },
      },
      capitalActivationRequestJson: JSON.stringify(sealedRequest),
      clickhouse: {
        ...baseConfig.clickhouse,
        password: Redacted.make(dummySecrets.clickhousePassword),
      },
      postgres: {
        ...baseConfig.postgres,
        url: Redacted.make(`postgresql://bayn:${dummySecrets.postgresPassword}@postgres.test:5432/bayn`),
      },
      alpaca: {
        provider: BrokerProvider.Alpaca,
        environment: BrokerEnvironment.Sandbox,
        identity: broker,
        baseUrl: alpacaSandboxBaseUrl,
        expectedAccountId: accountId,
        authorityGenerationHash: initialGeneration.generationHash,
        key: Redacted.make(dummySecrets.alpacaKey),
        secret: Redacted.make(dummySecrets.alpacaSecret),
        proxyUrl: 'http://proxy.test:3128',
        operationTimeoutMs: 30_000,
        retryAttempts: 0,
        reconciliationIntervalMs: 30_000,
      },
    },
    strategy: fixtureRuntime,
    parameterHash: strategy.parameterHash,
    strategyProtocolHash: strategy.protocolHash,
  })
  const embeddedBuild = {
    sourceRevision: runtimeBuild.sourceRevision,
    imageRepository: runtimeBuild.imageRepository,
    strategyBehaviorHash: runtimeBuild.strategyBehaviorHash,
    strategyParameterHash: runtimeBuild.strategyParameterHash,
  }
  const authorityStateFor = (generationHash: string, overrides: Partial<AuthorityState> = {}): AuthorityState => ({
    schemaVersion: 'bayn.paper-authority.v1',
    generationHash,
    maximum: Authority.Execution,
    effective: Authority.Execution,
    kill: KillState.Clear,
    version: 1,
    updatedAt: observedAt,
    ...overrides,
  })
  const generations = new Map<string, ResearchCapitalGrantGeneration>([
    [initialGeneration.generationHash, initialGeneration],
    [successorGeneration.generationHash, successorGeneration],
  ])
  const authorityStore = (getState: () => AuthorityState): ReadOnlyAuthorityStore => ({
    readAuthorityState: Effect.sync(getState),
    readResearchAuthorityGeneration: (hash) => Effect.succeed(generations.get(hash)),
  })
  return {
    plan,
    opening,
    pass,
    observedAt,
    initialGeneration,
    successorGeneration,
    embeddedBuild,
    makeApplication,
    authorityStateFor,
    authorityStore,
  }
}

const runCapturingStdout = (args: readonly string[], dependencies?: ControlOpeningCommandDependencies) => {
  const chunks: string[] = []
  const stdio = Stdio.make({
    args: Effect.succeed([]),
    stdin: Stream.empty,
    stderr: () => Sink.drain,
    stdout: () =>
      Sink.forEach((chunk) =>
        Effect.sync(() => {
          chunks.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk))
        }),
      ),
  })
  return runControlOpeningCommand(args, dependencies).pipe(
    Effect.provideService(Stdio.Stdio, stdio),
    Effect.provide(NodeServices.layer),
    Effect.exit,
    Effect.map((exit) => ({ exit, stdout: chunks.join('') })),
  )
}

const expectNoSecrets = (text: string) => {
  for (const secret of Object.values(dummySecrets)) expect(text).not.toContain(secret)
}

test('native opening help works without credentials or resource acquisition', async () => {
  const child = Bun.spawn([process.execPath, `${import.meta.dir}/control-opening-command.ts`, '--help'], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  expect(exitCode).toBe(0)
  expect(stdout).toContain('Usage: bayn-control-opening --plan')
  expect(stdout).toContain('--check')
  expect(stdout).toContain('--output')
  expect(stderr).toBe('')
})

test('parseControlOpeningArgs distinguishes read-only check from capture and rejects invalid combinations', () => {
  const hash = 'a'.repeat(64)
  expect(parseControlOpeningArgs(['--help'])).toEqual(Result.succeed({ _tag: 'Help' }))
  expect(parseControlOpeningArgs(['--plan', 'plan.json', '--plan-sha256', hash, '--check'])).toEqual(
    Result.succeed({ _tag: 'Check', planPath: 'plan.json', planHash: hash }),
  )
  expect(parseControlOpeningArgs(['--check', '--plan', 'plan.json', '--plan-sha256', hash])).toEqual(
    Result.succeed({ _tag: 'Check', planPath: 'plan.json', planHash: hash }),
  )
  expect(parseControlOpeningArgs(['--plan', 'plan.json', '--plan-sha256', hash, '--output', '/priv/out'])).toEqual(
    Result.succeed({ _tag: 'Capture', planPath: 'plan.json', planHash: hash, outputPath: '/priv/out' }),
  )
  for (const invalid of [
    [],
    ['--help', '--check'],
    ['--help', '--output', '/tmp/unused'],
    ['--plan', 'plan.json', '--plan-sha256', hash],
    ['--plan', 'plan.json', '--plan-sha256', hash, '--check', '--output', '/priv/out'],
    ['--plan', 'plan.json', '--plan-sha256', hash, '--check', '--check'],
    ['--plan', 'plan.json', '--plan-sha256', hash, '--check', 'extra'],
    ['--plan', 'plan.json', '--plan-sha256', 'A'.repeat(64), '--check'],
    ['--plan', '', '--plan-sha256', hash, '--check'],
    ['--plan', '--check', '--plan-sha256', hash, '--output', '/priv/out'],
    ['--plan', 'plan.json', '--plan', 'other.json', '--plan-sha256', hash, '--check'],
    ['--plan', 'plan.json', '--plan-sha256', hash, '--unknown', 'value', '--check'],
  ]) {
    const parsed = parseControlOpeningArgs(invalid)
    expect(Result.isFailure(parsed)).toBeTrue()
    if (Result.isFailure(parsed)) expect(parsed.failure.message).toBe(controlOpeningUsage)
  }
})

test.each([
  [],
  ['--help', '--output', '/tmp/unused'],
  ['--plan', 'x', '--plan-sha256', 'bad', '--output', 'x'],
  ['--plan', 'x', '--plan-sha256', 'a'.repeat(64), '--check', '--output', 'x'],
])('invalid opening arguments fail before loading runtime configuration', async (...args) => {
  const exit = await Effect.runPromiseExit(runControlOpeningCommand(args).pipe(Effect.provide(NodeServices.layer)))
  expect(exit._tag).toBe('Failure')
  expect(String(exit)).toContain('Usage: bayn-control-opening')
})

test('read-only --check validates an unchanged frozen plan against bound authority without side effects', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bayn-opening-check-valid-'))
  try {
    const x = commandFixture()
    const planPath = join(root, 'plan.json')
    const planText = `${JSON.stringify(x.plan, null, 2)}\n`
    const planHash = sha256(planText)
    writeFileSync(planPath, planText, 'utf8')
    let readOnlyReads = 0
    let captureAcquisitions = 0
    const { exit, stdout } = await Effect.runPromise(
      runCapturingStdout(['--plan', planPath, '--plan-sha256', planHash, '--check'], {
        embeddedBuild: x.embeddedBuild,
        loadApplication: Effect.succeed(x.makeApplication()),
        withReadOnlyAuthority: (_app, use) => {
          readOnlyReads++
          return use(x.authorityStore(() => x.authorityStateFor(x.initialGeneration.generationHash)))
        },
        withCaptureRuntime: () => {
          captureAcquisitions++
          return Effect.die('check mode must never acquire broker or reconciliation runtime')
        },
      }),
    )
    expect(exit._tag).toBe('Success')
    expect(readOnlyReads).toBe(1)
    expect(captureAcquisitions).toBe(0)
    expect(readdirSync(root)).toEqual(['plan.json'])
    expectNoSecrets(stdout)
    expect(JSON.parse(stdout)).toMatchObject({
      schemaVersion: 'bayn.control-opening-check.v1',
      planSha256: planHash,
      brokerIdentityHash: x.plan.candidate.broker.identityHash,
      requestHash: x.plan.candidate.requestHash,
      authorityGenerationHash: x.initialGeneration.generationHash,
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('read-only --check fails with both generation hashes when a release activated a successor generation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bayn-opening-check-stale-'))
  try {
    const x = commandFixture()
    const planPath = join(root, 'plan.json')
    const planText = `${JSON.stringify(x.plan, null, 2)}\n`
    const planHash = sha256(planText)
    writeFileSync(planPath, planText, 'utf8')
    let captureAcquisitions = 0
    const { exit, stdout } = await Effect.runPromise(
      runCapturingStdout(['--plan', planPath, '--plan-sha256', planHash, '--check'], {
        embeddedBuild: x.embeddedBuild,
        loadApplication: Effect.succeed(x.makeApplication()),
        withReadOnlyAuthority: (_app, use) =>
          use(x.authorityStore(() => x.authorityStateFor(x.successorGeneration.generationHash, { version: 2 }))),
        withCaptureRuntime: () => {
          captureAcquisitions++
          return Effect.die('check mode must never acquire broker or reconciliation runtime')
        },
      }),
    )
    expect(exit._tag).toBe('Failure')
    expect(stdout).toBe('')
    expect(captureAcquisitions).toBe(0)
    expect(readdirSync(root)).toEqual(['plan.json'])
    const rendered = String(exit)
    expect(rendered).toContain('Current authority differs from the frozen candidate')
    expect(rendered).toContain(x.successorGeneration.generationHash)
    expect(rendered).toContain(x.initialGeneration.generationHash)
    expectNoSecrets(rendered)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('read-only --check rejects a mismatched deployed build before opening PostgreSQL', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bayn-opening-check-build-'))
  try {
    const x = commandFixture()
    const planPath = join(root, 'plan.json')
    const planText = `${JSON.stringify(x.plan, null, 2)}\n`
    const planHash = sha256(planText)
    writeFileSync(planPath, planText, 'utf8')
    let authorityReads = 0
    const { exit, stdout } = await Effect.runPromise(
      runCapturingStdout(['--plan', planPath, '--plan-sha256', planHash, '--check'], {
        embeddedBuild: x.embeddedBuild,
        loadApplication: Effect.succeed(x.makeApplication({ sourceRevision: 'f'.repeat(40) })),
        withReadOnlyAuthority: (_app, use) => {
          authorityReads++
          return use(x.authorityStore(() => x.authorityStateFor(x.initialGeneration.generationHash)))
        },
        withCaptureRuntime: () => Effect.die('check mode must never acquire broker or reconciliation runtime'),
      }),
    )
    expect(exit._tag).toBe('Failure')
    expect(stdout).toBe('')
    expect(authorityReads).toBe(0)
    expect(readdirSync(root)).toEqual(['plan.json'])
    expect(String(exit)).toContain('Frozen plan differs from the deployed sandbox runtime')
    expectNoSecrets(String(exit))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('read-only --check fails when durable authority is OBSERVE or embedded build metadata is missing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bayn-opening-check-unbound-'))
  try {
    const x = commandFixture()
    const planPath = join(root, 'plan.json')
    const planText = `${JSON.stringify(x.plan, null, 2)}\n`
    const planHash = sha256(planText)
    writeFileSync(planPath, planText, 'utf8')
    const observeCheck = await Effect.runPromise(
      runCapturingStdout(['--plan', planPath, '--plan-sha256', planHash, '--check'], {
        embeddedBuild: x.embeddedBuild,
        loadApplication: Effect.succeed(x.makeApplication()),
        withReadOnlyAuthority: (_app, use) =>
          use(
            x.authorityStore(() =>
              x.authorityStateFor(x.initialGeneration.generationHash, {
                maximum: Authority.Observe,
                effective: Authority.Observe,
              }),
            ),
          ),
        withCaptureRuntime: () => Effect.die('check mode must never acquire broker or reconciliation runtime'),
      }),
    )
    expect(observeCheck.exit._tag).toBe('Failure')
    expect(observeCheck.stdout).toBe('')
    expect(String(observeCheck.exit)).toContain('durable capital recovery requires mutation-capable authority')

    let configLoads = 0
    const noBuildCheck = await Effect.runPromise(
      runCapturingStdout(['--plan', planPath, '--plan-sha256', planHash, '--check'], {
        embeddedBuild: undefined,
        loadApplication: Effect.sync(() => {
          configLoads++
          return x.makeApplication()
        }),
      }),
    )
    expect(noBuildCheck.exit._tag).toBe('Failure')
    expect(configLoads).toBe(0)
    expect(String(noBuildCheck.exit)).toContain('Opening capture requires the deployed embedded production build')

    const badHashCheck = await Effect.runPromise(
      runCapturingStdout(['--plan', planPath, '--plan-sha256', '0'.repeat(64), '--check'], {
        embeddedBuild: x.embeddedBuild,
        loadApplication: Effect.sync(() => {
          configLoads++
          return x.makeApplication()
        }),
      }),
    )
    expect(badHashCheck.exit._tag).toBe('Failure')
    expect(badHashCheck.stdout).toBe('')
    expect(configLoads).toBe(0)
    expect(String(badHashCheck.exit)).toContain('Frozen plan hash differs')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('capture still re-checks authority after an earlier passing --check and rejects drift without reconciliation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bayn-opening-drift-'))
  try {
    const x = commandFixture()
    const planPath = join(root, 'plan.json')
    const planText = `${JSON.stringify(x.plan, null, 2)}\n`
    const planHash = sha256(planText)
    writeFileSync(planPath, planText, 'utf8')
    let activeAuthority = x.authorityStateFor(x.initialGeneration.generationHash)
    let reconciliations = 0
    const dependencies: ControlOpeningCommandDependencies = {
      embeddedBuild: x.embeddedBuild,
      loadApplication: Effect.succeed(x.makeApplication()),
      withReadOnlyAuthority: (_app, use) => use(x.authorityStore(() => activeAuthority)),
      withCaptureRuntime: (_app, use) =>
        use({
          authority: x.authorityStore(() => activeAuthority),
          reconcile: Effect.sync(() => {
            reconciliations++
            return x.pass
          }),
          now: Effect.succeed(x.observedAt),
        }),
    }

    const preflight = await Effect.runPromise(
      runCapturingStdout(['--plan', planPath, '--plan-sha256', planHash, '--check'], dependencies),
    )
    expect(preflight.exit._tag).toBe('Success')
    expect(reconciliations).toBe(0)

    // Successor generation activates between preflight and physical opening capture.
    activeAuthority = x.authorityStateFor(x.successorGeneration.generationHash, { version: 2 })
    const driftOutput = join(root, 'capture-drift')
    const driftedCapture = await Effect.runPromise(
      runCapturingStdout(['--plan', planPath, '--plan-sha256', planHash, '--output', driftOutput], dependencies),
    )
    expect(driftedCapture.exit._tag).toBe('Failure')
    expect(reconciliations).toBe(0)
    expect(existsSync(join(driftOutput, 'opening.json'))).toBeFalse()
    expect(existsSync(join(driftOutput, 'opening-receipt.json'))).toBeFalse()
    const rendered = String(driftedCapture.exit)
    expect(rendered).toContain('Current authority differs from the frozen candidate')
    expect(rendered).toContain(x.successorGeneration.generationHash)
    expect(rendered).toContain(x.initialGeneration.generationHash)
    expectNoSecrets(rendered)

    // Matching authority captures once and retains existing-output EEXIST fence.
    activeAuthority = x.authorityStateFor(x.initialGeneration.generationHash)
    const validOutput = join(root, 'capture-valid')
    const captured = await Effect.runPromise(
      runCapturingStdout(['--plan', planPath, '--plan-sha256', planHash, '--output', validOutput], dependencies),
    )
    expect(captured.exit._tag).toBe('Success')
    expect(reconciliations).toBe(1)
    const openingText = readFileSync(join(validOutput, 'opening.json'), 'utf8')
    expect(JSON.parse(captured.stdout)).toEqual({ outputPath: validOutput, openingSha256: sha256(openingText) })
    expect(existsSync(join(validOutput, 'opening-receipt.json'))).toBeTrue()

    const repeated = await Effect.runPromise(
      runCapturingStdout(['--plan', planPath, '--plan-sha256', planHash, '--output', validOutput], dependencies),
    )
    expect(repeated.exit._tag).toBe('Failure')
    expect(reconciliations).toBe(1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
