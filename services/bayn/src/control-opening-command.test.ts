import { expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect, Redacted, Result } from 'effect'

import type { ApplicationPlan } from './app'
import { alpacaLiveBaseUrl, alpacaSandboxBaseUrl } from './broker/connection'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from './broker/identity'
import { configuredCapitalActivation } from './composition/capital-activation'
import { makeRuntimeProvenanceResult, makeStrategyProtocolHashResult } from './contracts'
import { BrokerAccess, CapitalAuthorityKind } from './execution/authority'
import { makeResearchCapitalActivationRequest, makeResearchCapitalPlanHash } from './execution/configuration'
import {
  makeExecutionRiskPolicy,
  makeV7PaperExecutionRiskPolicy,
  makeV8PaperExecutionRiskPolicy,
} from './execution/risk-policy'
import { canonicalHashV1Result, sha256 } from './hash'
import {
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
  decodeJevProtocol,
  defaultJevProtocolDocument,
  jevBehaviorHash,
} from './jev/protocol'
import { makeJevStrategyRuntime } from './strategy'
import type { Policy } from './risk'
import { config as baseConfig } from './testing/runtime-fixtures'
import { controlBindingFixture } from './intraday-replay/control-binding.test-support'
import {
  controlOpeningUsage,
  resolveControlOpeningRuntime,
  runControlOpeningCommand,
} from './control-opening-command'

const validHash = 'a'.repeat(64)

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
  expect(stdout.trim()).toBe(controlOpeningUsage)
  expect(stdout).toContain('--check')
  expect(stdout).toContain('--output')
  expect(stderr).toBe('')
})

test.each([
  [],
  ['--help', '--output', '/tmp/unused'],
  ['--help', '--check'],
  ['--plan', 'x', '--plan-sha256', 'bad', '--output', 'x'],
  ['--plan', 'x', '--plan-sha256', 'bad', '--check'],
  ['--plan', 'x', '--plan-sha256', validHash],
  ['--plan', 'x', '--plan-sha256', validHash, '--check', '--output', 'out'],
  ['--plan', 'x', '--plan-sha256', validHash, '--output', 'out', '--check'],
  ['--plan', 'x', '--plan-sha256', validHash, '--check', 'extra'],
  ['--check', '--plan', 'x', '--plan-sha256', validHash],
  ['--plan-sha256', validHash, '--plan', 'x', '--check'],
  ['--output', 'out', '--plan', 'x', '--plan-sha256', validHash],
  ['--plan', '', '--plan-sha256', validHash, '--check'],
  ['--plan', '--check', '--plan-sha256', validHash, '--output', 'out'],
])('invalid or reordered opening arguments fail before loading runtime configuration', async (...args) => {
  const exit = await Effect.runPromiseExit(runControlOpeningCommand(args).pipe(Effect.provide(NodeServices.layer)))
  expect(exit._tag).toBe('Failure')
  expect(String(exit)).toContain('Usage: bayn-control-opening')
})

test('--check validates plan sha256 and embedded production build before loading runtime config or touching output', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bayn-control-opening-cli-'))
  try {
    const planPath = join(root, 'plan.json')
    const planText = `${JSON.stringify(controlBindingFixture().plan, null, 2)}\n`
    const planHash = sha256(planText)
    writeFileSync(planPath, planText, 'utf8')

    const hashMismatch = await Effect.runPromiseExit(
      runControlOpeningCommand(['--plan', planPath, '--plan-sha256', '0'.repeat(64), '--check']).pipe(
        Effect.provide(NodeServices.layer),
      ),
    )
    expect(hashMismatch._tag).toBe('Failure')
    expect(String(hashMismatch)).toContain('Frozen plan hash differs')
    expect(readdirSync(root)).toEqual(['plan.json'])

    const missingBuild = await Effect.runPromiseExit(
      runControlOpeningCommand(['--plan', planPath, '--plan-sha256', planHash, '--check']).pipe(
        Effect.provide(NodeServices.layer),
      ),
    )
    expect(missingBuild._tag).toBe('Failure')
    expect(String(missingBuild)).toContain('Opening capture requires the deployed embedded production build')
    expect(readdirSync(root)).toEqual(['plan.json'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

const makeOpeningApplicationFixture = (
  protocolDoc:
    | typeof defaultJevProtocolDocument
    | typeof candidateJevProtocolV59Document
    | typeof candidateJevProtocolV60Document,
  environment: BrokerEnvironment.Sandbox,
  riskPolicy: Policy,
) => {
  const protocol = Result.getOrThrow(decodeJevProtocol(protocolDoc))
  const parameterHash = Result.getOrThrow(canonicalHashV1Result(protocolDoc))
  const accountId = riskPolicy.accountId
  const broker = Result.getOrThrow(
    makeBrokerIdentity({
      schemaVersion: 'bayn.broker-identity.v2',
      provider: BrokerProvider.Alpaca,
      environment,
      accountId,
    }),
  )
  const provenance = Result.getOrThrow(
    makeRuntimeProvenanceResult({
      sourceRevision: baseConfig.build.sourceRevision,
      image: { repository: baseConfig.build.imageRepository, digest: baseConfig.build.imageDigest },
      strategy: {
        name: 'jev',
        behaviorHash: jevBehaviorHash,
        parameterHash,
        parameterSchemaVersion: protocolDoc.schemaVersion,
      },
    }),
  )
  const strategy = makeJevStrategyRuntime(protocol, provenance)
  const strategyIdentity = {
    ...strategy.provenance.strategy,
    protocolHash: Result.getOrThrow(makeStrategyProtocolHashResult(strategy.provenance.strategy)),
  }
  const riskPolicyHash = Result.getOrThrow(canonicalHashV1Result(riskPolicy))
  const requestMaterial = {
    activation: {
      sourceRevision: provenance.sourceRevision,
      imageRepository: provenance.image.repository,
      imageDigest: provenance.image.digest,
    },
    strategy: strategyIdentity,
    broker: { environment, accountId, identityHash: broker.identityHash },
    riskPolicyHash,
    limits: { maxOpenOrders: 0 as const, maxPositions: 0 as const },
  }
  const planHash = Result.getOrThrow(
    makeResearchCapitalPlanHash({ schemaVersion: 'bayn.research-execution-plan.v1', ...requestMaterial }),
  )
  const request = Result.getOrThrow(
    makeResearchCapitalActivationRequest({
      schemaVersion: 'bayn.research-execution-mandate.v1',
      grant: { _tag: 'Research', planHash },
      ...requestMaterial,
    }),
  )
  const application: ApplicationPlan = {
    _tag: 'AutonomousService',
    config: {
      ...baseConfig,
      build: {
        ...baseConfig.build,
        strategyBehaviorHash: strategyIdentity.behaviorHash,
        strategyParameterHash: strategyIdentity.parameterHash,
      },
      runtimeMode: 'AutonomousService',
      execution: {
        brokerIdentity: broker,
        brokerAccess: BrokerAccess.ReadOnly,
        capitalAuthority: { _tag: CapitalAuthorityKind.None },
      },
      capitalActivationRequestJson: JSON.stringify(request),
      alpaca: {
        provider: BrokerProvider.Alpaca,
        environment,
        identity: broker,
        baseUrl: alpacaSandboxBaseUrl,
        expectedAccountId: accountId,
        authorityGenerationHash: sha256('generation'),
        key: Redacted.make('test-key'),
        secret: Redacted.make('test-secret'),
        proxyUrl: 'http://proxy.test:3128',
        operationTimeoutMs: 30_000,
        retryAttempts: 0,
        reconciliationIntervalMs: 30_000,
      },
    },
    strategy,
    parameterHash,
    strategyProtocolHash: strategyIdentity.protocolHash,
  }
  const configured = Result.getOrThrow(configuredCapitalActivation(application))
  if (configured === null) throw new Error('Expected configured capital activation')
  return { application, configured, broker, request }
}

test('resolveControlOpeningRuntime binds risk policy from the actual strategy protocol', async () => {
  const accountId = 'control-opening-protocol-test'
  const universe = candidateJevProtocolV60Document.universe
  const v8 = Result.getOrThrow(makeV8PaperExecutionRiskPolicy(accountId, universe))
  const v7 = Result.getOrThrow(makeV7PaperExecutionRiskPolicy(accountId, universe))
  const v6 = Result.getOrThrow(makeExecutionRiskPolicy(accountId, universe, BrokerEnvironment.Sandbox))
  const v4Live = Result.getOrThrow(makeExecutionRiskPolicy(accountId, universe, BrokerEnvironment.Live))

  // v60 Sandbox accepts V8 and rejects V7, v6, and Live.
  const v60Ok = makeOpeningApplicationFixture(candidateJevProtocolV60Document, BrokerEnvironment.Sandbox, v8)
  const resolvedV60 = await Effect.runPromise(resolveControlOpeningRuntime(v60Ok.application, v60Ok.configured))
  expect(resolvedV60.policy).toEqual(v8)
  expect(resolvedV60.broker).toEqual(v60Ok.broker)
  expect(resolvedV60.requestHash).toBe(v60Ok.request.requestHash)
  for (const policy of [v7, v6] as const) {
    const bad = makeOpeningApplicationFixture(candidateJevProtocolV60Document, BrokerEnvironment.Sandbox, policy)
    const exit = await Effect.runPromiseExit(resolveControlOpeningRuntime(bad.application, bad.configured))
    expect(exit._tag).toBe('Failure')
  }
  const v60LiveApp: ApplicationPlan = {
    ...v60Ok.application,
    config: {
      ...v60Ok.application.config,
      alpaca: { ...v60Ok.application.config.alpaca, environment: BrokerEnvironment.Live, baseUrl: alpacaLiveBaseUrl },
    },
  }
  expect((await Effect.runPromiseExit(resolveControlOpeningRuntime(v60LiveApp, v60Ok.configured)))._tag).toBe('Failure')
  const v60LiveV4 = makeOpeningApplicationFixture(candidateJevProtocolV60Document, BrokerEnvironment.Sandbox, v4Live)
  expect(
    (
      await Effect.runPromiseExit(
        resolveControlOpeningRuntime(
          {
            ...v60LiveV4.application,
            config: {
              ...v60LiveV4.application.config,
              alpaca: {
                ...v60LiveV4.application.config.alpaca,
                environment: BrokerEnvironment.Live,
                baseUrl: alpacaLiveBaseUrl,
              },
            },
          },
          v60LiveV4.configured,
        ),
      )
    )._tag,
  ).toBe('Failure')

  // v59 Sandbox accepts V7 and rejects V8 and Live.
  const v59Ok = makeOpeningApplicationFixture(candidateJevProtocolV59Document, BrokerEnvironment.Sandbox, v7)
  expect((await Effect.runPromise(resolveControlOpeningRuntime(v59Ok.application, v59Ok.configured))).policy).toEqual(
    v7,
  )
  const v59BadV8 = makeOpeningApplicationFixture(candidateJevProtocolV59Document, BrokerEnvironment.Sandbox, v8)
  expect((await Effect.runPromiseExit(resolveControlOpeningRuntime(v59BadV8.application, v59BadV8.configured)))._tag).toBe(
    'Failure',
  )
  const v59LiveApp: ApplicationPlan = {
    ...v59Ok.application,
    config: {
      ...v59Ok.application.config,
      alpaca: { ...v59Ok.application.config.alpaca, environment: BrokerEnvironment.Live, baseUrl: alpacaLiveBaseUrl },
    },
  }
  expect((await Effect.runPromiseExit(resolveControlOpeningRuntime(v59LiveApp, v59Ok.configured)))._tag).toBe('Failure')

  // Legacy v50 Sandbox accepts v6 and rejects V8.
  const v50Ok = makeOpeningApplicationFixture(defaultJevProtocolDocument, BrokerEnvironment.Sandbox, v6)
  expect((await Effect.runPromise(resolveControlOpeningRuntime(v50Ok.application, v50Ok.configured))).policy).toEqual(
    v6,
  )
  const v50Bad = makeOpeningApplicationFixture(defaultJevProtocolDocument, BrokerEnvironment.Sandbox, v8)
  const v50BadExit = await Effect.runPromiseExit(resolveControlOpeningRuntime(v50Bad.application, v50Bad.configured))
  expect(v50BadExit._tag).toBe('Failure')
})
