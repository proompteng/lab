import { expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Deferred, Effect, Fiber, Redacted, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import type { ApplicationPlan } from '../app'
import { alpacaSandboxBaseUrl } from '../broker/connection'
import { BrokerEnvironment, BrokerProvider } from '../broker/identity'
import { readBoundCapitalActivationGeneration } from '../composition/capital-activation'
import { makeStrategyProtocolHashResult } from '../contracts'
import { BrokerAccess, CapitalAuthorityKind } from '../execution/authority'
import {
  makeResearchCapitalActivationRequest,
  makeResearchCapitalPlanHash,
  researchCapitalGrantProof,
} from '../execution/configuration'
import {
  Authority,
  KillState,
  makeResearchCapitalGrantGenerationResult,
  type AuthorityState,
  type ResearchCapitalGrantGeneration,
} from '../execution/contracts'
import { makeExecutionRiskPolicy } from '../execution/risk-policy'
import { canonicalHashV1Result, sha256 } from '../hash'
import type { ReconciliationPassResult } from '../reconciler'
import { config as baseConfig, fixtureRuntime } from '../testing/runtime-fixtures'
import { ControlStudyOpeningSchema, ControlStudyPlanSchema } from './control-binding'
import { controlBindingFixture } from './control-binding.test-support'
import { ControlStudyFailure } from './control-portfolio'
import {
  captureControlStudyOpening,
  retainControlStudyOpening,
  verifyControlStudyOpeningPreflight,
} from './control-opening'

const fixture = () => {
  const raw = controlBindingFixture()
  const plan = Result.getOrThrow(Schema.decodeUnknownResult(ControlStudyPlanSchema)(raw.plan))
  const opening = Result.getOrThrow(Schema.decodeUnknownResult(ControlStudyOpeningSchema)(raw.opening))
  const runtime = {
    broker: opening.broker,
    requestHash: opening.requestHash,
    build: opening.build,
    policy: opening.inputs.policy,
  }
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
  const capture = (reconcile = Effect.succeed(pass)) =>
    captureControlStudyOpening(plan, runtime, {
      readPostedCashFees: () => Effect.die('unexpected fee read'),
      readBoundGeneration: Effect.succeed(opening.inputs.authority.generationHash),
      reconcile,
      now: Effect.succeed(observedAt),
    })
  return { plan, opening, runtime, pass, capture }
}

test('pre-open fee read uses the reconciled account and its exact observation time', async () => {
  const x = fixture()
  const account = x.pass.brokerState.account
  const riskContext = { ...x.pass.riskContext, dayStartEquityMicros: String(BigInt(account.equityMicros) + 1140000n) }
  for (const debit of ['1140000', null, '10000']) {
    const captured = await Effect.runPromise(
      captureControlStudyOpening(x.plan, x.runtime, {
        readBoundGeneration: Effect.succeed(x.opening.inputs.authority.generationHash),
        readPostedCashFees: (id, at) => {
          expect([id, at]).toEqual([account.accountId, account.observedAt])
          return Effect.succeed(debit)
        },
        reconcile: Effect.succeed({ ...x.pass, riskContext }),
        now: Effect.succeed(x.opening.inputs.observedAt),
      }),
    )
    expect(captured.postedCashFeesMicros).toBe(debit ?? undefined)
    expect(captured.inputs.dayStartEquityMicros).toBe(riskContext.dayStartEquityMicros)
    expect(captured.inputs.portfolio.brokerState.account).toEqual(account)
  }
})

test('native capture retains the exact preflight including accounting identity, peak and used budgets', async () => {
  const x = fixture()
  const actual = await Effect.runPromise(x.capture())
  expect(actual).toEqual(x.opening)
  const used = {
    ...x.pass,
    riskContext: {
      ...x.pass.riskContext,
      dailyTradedNotionalMicros: '1234',
      dayStartEquityMicros: '999999999999',
      peakEquityMicros: '999999999999',
    },
  }
  const captured = await Effect.runPromise(x.capture(Effect.succeed(used)))
  expect(captured.dailyTradedNotionalMicros).toBe('1234')
  expect(captured.inputs.dayStartEquityMicros).toBe('999999999999')
  expect(captured.inputs.peakEquityMicros).toBe('999999999999')
  expect(captured.inputs.portfolio.brokerState.accountingHash).toBe(x.pass.brokerState.accountingHash)
  expect(Schema.is(ControlStudyOpeningSchema)(captured)).toBeTrue()
})

test('preflight verifies runtime and bound authority without reconciliation and reports generation mismatch hashes', async () => {
  const x = fixture()
  const matched = await Effect.runPromise(
    verifyControlStudyOpeningPreflight(x.plan, x.runtime, {
      readBoundGeneration: Effect.succeed(x.opening.inputs.authority.generationHash),
    }),
  )
  expect(matched).toEqual({
    brokerIdentityHash: x.runtime.broker.identityHash,
    requestHash: x.runtime.requestHash,
    authorityGenerationHash: x.plan.candidate.authorityGenerationHash,
  })

  const successor = sha256('successor generation')
  const stale = await Effect.runPromise(
    verifyControlStudyOpeningPreflight(x.plan, x.runtime, {
      readBoundGeneration: Effect.succeed(successor),
    }).pipe(Effect.result),
  )
  expect(Result.isFailure(stale)).toBeTrue()
  if (Result.isFailure(stale)) {
    expect(stale.failure).toBeInstanceOf(ControlStudyFailure)
    if (stale.failure instanceof ControlStudyFailure) {
      expect(stale.failure.message).toContain('Current authority differs from the frozen candidate')
      expect(stale.failure.message).toContain(successor)
      expect(stale.failure.message).toContain(x.plan.candidate.authorityGenerationHash)
    }
  }
})

test('preflight with real readBoundCapitalActivationGeneration catches successor drift without reconciliation and capture still re-checks', async () => {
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
  const requestMaterial = {
    activation: {
      sourceRevision: runtimeBuild.sourceRevision,
      imageRepository: runtimeBuild.imageRepository,
      imageDigest: runtimeBuild.imageDigest,
    },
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
        backtest: { ...raw.plan.controlTemplate.backtest, build: runtimeBuild },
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
        authority: { ...raw.opening.inputs.authority, generationHash: initialGeneration.generationHash },
      },
    }),
  )
  const runtime = { broker, requestHash: sealedRequest.requestHash, build: runtimeBuild, policy }
  const application: ApplicationPlan = {
    _tag: 'AutonomousService',
    config: {
      ...baseConfig,
      runtimeMode: 'AutonomousService',
      execution: {
        brokerIdentity: broker,
        brokerAccess: BrokerAccess.ReadOnly,
        capitalAuthority: { _tag: CapitalAuthorityKind.None },
      },
      capitalActivationRequestJson: JSON.stringify(sealedRequest),
      alpaca: {
        provider: BrokerProvider.Alpaca,
        environment: BrokerEnvironment.Sandbox,
        identity: broker,
        baseUrl: alpacaSandboxBaseUrl,
        expectedAccountId: accountId,
        authorityGenerationHash: initialGeneration.generationHash,
        key: Redacted.make('alpaca-key-never-emit'),
        secret: Redacted.make('alpaca-secret-never-emit'),
        proxyUrl: 'http://proxy.test:3128',
        operationTimeoutMs: 30_000,
        retryAttempts: 0,
        reconciliationIntervalMs: 30_000,
      },
    },
    strategy: fixtureRuntime,
    parameterHash: strategy.parameterHash,
    strategyProtocolHash: strategy.protocolHash,
  }
  const generations = new Map<string, ResearchCapitalGrantGeneration>([
    [initialGeneration.generationHash, initialGeneration],
    [successorGeneration.generationHash, successorGeneration],
  ])
  let activeAuthority: AuthorityState = {
    schemaVersion: 'bayn.paper-authority.v1',
    generationHash: initialGeneration.generationHash,
    maximum: Authority.Execution,
    effective: Authority.Execution,
    kill: KillState.Clear,
    version: 1,
    updatedAt: opening.inputs.observedAt,
  }
  const readBoundGeneration = readBoundCapitalActivationGeneration(application, sealedRequest, null, null, {
    readAuthorityState: Effect.sync(() => activeAuthority),
    readResearchAuthorityGeneration: (hash) => Effect.succeed(generations.get(hash)),
  }).pipe(Effect.map((generation) => generation.generationHash))

  const matched = await Effect.runPromise(verifyControlStudyOpeningPreflight(plan, runtime, { readBoundGeneration }))
  expect(matched).toEqual({
    brokerIdentityHash: broker.identityHash,
    requestHash: sealedRequest.requestHash,
    authorityGenerationHash: initialGeneration.generationHash,
  })

  // Legitimate release activates a bound successor generation before physical opening.
  activeAuthority = { ...activeAuthority, generationHash: successorGeneration.generationHash, version: 2 }
  const stale = await Effect.runPromise(
    verifyControlStudyOpeningPreflight(plan, runtime, { readBoundGeneration }).pipe(Effect.result),
  )
  expect(Result.isFailure(stale)).toBeTrue()
  if (Result.isFailure(stale)) {
    expect(stale.failure).toBeInstanceOf(ControlStudyFailure)
    if (stale.failure instanceof ControlStudyFailure) {
      expect(stale.failure.message).toContain('Current authority differs from the frozen candidate')
      expect(stale.failure.message).toContain(successorGeneration.generationHash)
      expect(stale.failure.message).toContain(initialGeneration.generationHash)
      expect(stale.failure.message).not.toContain('alpaca-key-never-emit')
      expect(stale.failure.message).not.toContain('alpaca-secret-never-emit')
    }
  }

  // Capture still re-checks at capture time and rejects drift before reconciliation or receipt publication.
  const root = mkdtempSync(join(tmpdir(), 'bayn-opening-drift-capture-'))
  try {
    let reconciliations = 0
    const output = join(root, 'capture')
    const capture = captureControlStudyOpening(plan, runtime, {
      readPostedCashFees: () => Effect.die('unexpected fee read'),
      readBoundGeneration,
      reconcile: Effect.sync(() => {
        reconciliations++
        return fixture().pass
      }),
      now: Effect.succeed(opening.inputs.observedAt),
    })
    const drifted = await Effect.runPromiseExit(
      retainControlStudyOpening(output, sha256('plan bytes'), capture).pipe(Effect.provide(NodeServices.layer)),
    )
    expect(drifted._tag).toBe('Failure')
    expect(reconciliations).toBe(0)
    expect(existsSync(join(output, 'opening.json'))).toBeFalse()
    expect(existsSync(join(output, 'opening-receipt.json'))).toBeFalse()
    expect(String(drifted)).toContain(successorGeneration.generationHash)
    expect(String(drifted)).toContain(initialGeneration.generationHash)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }

  // OBSERVE authority is rejected by readBoundCapitalActivationGeneration.
  activeAuthority = { ...activeAuthority, maximum: Authority.Observe, effective: Authority.Observe }
  const observe = await Effect.runPromise(
    verifyControlStudyOpeningPreflight(plan, runtime, { readBoundGeneration }).pipe(Effect.result),
  )
  expect(Result.isFailure(observe)).toBeTrue()
  expect(String(observe)).toContain('durable capital recovery requires mutation-capable authority')
})

test.each(['live account', 'other request', 'other build', 'changed policy'] as const)(
  'preflight rejects %s before reading bound authority',
  async (fault) => {
    const x = fixture()
    if (fault === 'live account') x.runtime.broker = { ...x.runtime.broker, environment: BrokerEnvironment.Live }
    if (fault === 'other request') x.runtime.requestHash = sha256('other request')
    if (fault === 'other build') x.runtime.build = { ...x.runtime.build, sourceRevision: 'f'.repeat(40) }
    if (fault === 'changed policy') x.runtime.policy = { ...x.runtime.policy, maxDrawdownMicros: '1' }
    let authorityReads = 0
    const exit = await Effect.runPromiseExit(
      verifyControlStudyOpeningPreflight(x.plan, x.runtime, {
        readBoundGeneration: Effect.sync(() => {
          authorityReads++
          return x.opening.inputs.authority.generationHash
        }),
      }),
    )
    expect(exit._tag).toBe('Failure')
    expect(authorityReads).toBe(0)
  },
)

test.each(['live account', 'other request', 'other build', 'changed policy', 'other authority'] as const)(
  'capture rejects %s before native reconciliation',
  async (fault) => {
    const x = fixture()
    if (fault === 'live account') x.runtime.broker = { ...x.runtime.broker, environment: BrokerEnvironment.Live }
    if (fault === 'other request') x.runtime.requestHash = sha256('other request')
    if (fault === 'other build') x.runtime.build = { ...x.runtime.build, sourceRevision: 'f'.repeat(40) }
    if (fault === 'changed policy') x.runtime.policy = { ...x.runtime.policy, maxDrawdownMicros: '1' }
    let reconciliations = 0
    const otherGeneration = sha256('other generation')
    const exit = await Effect.runPromiseExit(
      captureControlStudyOpening(x.plan, x.runtime, {
        readPostedCashFees: () => Effect.die('unexpected fee read'),
        readBoundGeneration: Effect.succeed(
          fault === 'other authority' ? otherGeneration : x.opening.inputs.authority.generationHash,
        ),
        reconcile: Effect.sync(() => {
          reconciliations++
          return x.pass
        }),
        now: Effect.succeed(x.opening.inputs.observedAt),
      }),
    )
    expect(exit._tag).toBe('Failure')
    expect(reconciliations).toBe(0)
    if (fault === 'other authority') {
      expect(String(exit)).toContain(otherGeneration)
      expect(String(exit)).toContain(x.plan.candidate.authorityGenerationHash)
    }
  },
)

test('capture rejects an authority change during the native pass', async () => {
  const x = fixture()
  const rotatedGeneration = sha256('other generation')
  const changed = {
    ...x.pass,
    riskContext: {
      ...x.pass.riskContext,
      authority: { ...x.opening.inputs.authority, generationHash: rotatedGeneration },
      authorityObservedAt: x.opening.inputs.authorityObservedAt,
    },
  }
  const exit = await Effect.runPromiseExit(x.capture(Effect.succeed(changed)))
  expect(exit._tag).toBe('Failure')
  expect(String(exit)).toContain(rotatedGeneration)
  expect(String(exit)).toContain(x.plan.candidate.authorityGenerationHash)
})

test('failed native request-to-generation verification propagates before reconciliation', async () => {
  const x = fixture()
  let reconciliations = 0
  const result = await Effect.runPromise(
    captureControlStudyOpening(x.plan, x.runtime, {
      readPostedCashFees: () => Effect.die('unexpected fee read'),
      readBoundGeneration: Effect.fail('durable generation belongs to another request'),
      reconcile: Effect.sync(() => {
        reconciliations++
        return x.pass
      }),
      now: Effect.succeed(x.opening.inputs.observedAt),
    }).pipe(Effect.result),
  )
  expect(result).toEqual(Result.fail('durable generation belongs to another request'))
  expect(reconciliations).toBe(0)
})

test('private capture publishes its receipt last and an existing output prevents repeated reconciliation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bayn-native-opening-'))
  try {
    const x = fixture()
    const output = join(root, 'capture')
    let captures = 0
    const capture = x.capture(
      Effect.sync(() => {
        captures++
        return x.pass
      }),
    )
    const run = retainControlStudyOpening(output, sha256('plan bytes'), capture).pipe(
      Effect.provide(NodeServices.layer),
    )
    const result = await Effect.runPromise(run)
    const text = readFileSync(join(output, 'opening.json'), 'utf8')
    expect(result.openingSha256).toBe(sha256(text))
    expect(JSON.parse(text)).toEqual(x.opening)
    expect(JSON.parse(readFileSync(join(output, 'opening-receipt.json'), 'utf8'))).toMatchObject({
      planSha256: sha256('plan bytes'),
      openingSha256: sha256(text),
    })
    expect(statSync(output).mode & 0o777).toBe(0o700)
    expect(statSync(join(output, 'opening.json')).mode & 0o777).toBe(0o600)
    expect(statSync(join(output, 'opening-receipt.json')).mode & 0o777).toBe(0o600)
    expect(existsSync(join(output, 'opening-receipt.json.tmp'))).toBeFalse()
    expect((await Effect.runPromiseExit(run))._tag).toBe('Failure')
    expect(captures).toBe(1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test.each(['failure', 'defect', 'interruption'] as const)(
  'a native %s closes the capture and cannot publish a receipt',
  async (kind) => {
    const root = mkdtempSync(join(tmpdir(), 'bayn-native-opening-failure-'))
    try {
      const output = join(root, 'capture')
      let releases = 0
      const failure =
        kind === 'failure'
          ? Effect.fail('native reconciliation failed')
          : kind === 'defect'
            ? Effect.die('native defect')
            : Effect.interrupt
      const capture = Effect.scoped(
        Effect.acquireRelease(Effect.void, () =>
          Effect.sync(() => {
            releases++
          }),
        ).pipe(Effect.andThen(failure)),
      )
      const exit = await Effect.runPromiseExit(
        retainControlStudyOpening(output, sha256('plan bytes'), capture).pipe(Effect.provide(NodeServices.layer)),
      )
      expect(exit._tag).toBe('Failure')
      expect(releases).toBe(1)
      expect(existsSync(join(output, 'opening.json'))).toBeFalse()
      expect(existsSync(join(output, 'opening-receipt.json'))).toBeFalse()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

test('a capture deadline cancels stalled reconciliation and releases its scope without a receipt', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bayn-native-opening-timeout-'))
  try {
    const output = join(root, 'capture')
    let releases = 0
    await Effect.runPromise(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>()
        const capture = Effect.scoped(
          Effect.acquireRelease(Deferred.succeed(started, undefined), () =>
            Effect.sync(() => {
              releases++
            }),
          ).pipe(Effect.andThen(Effect.never)),
        ).pipe(Effect.timeout('100 millis'))
        const fiber = yield* retainControlStudyOpening(output, sha256('plan bytes'), capture).pipe(
          Effect.forkChild({ startImmediately: true }),
        )
        yield* Deferred.await(started)
        yield* TestClock.adjust(100)
        expect((yield* Fiber.await(fiber))._tag).toBe('Failure')
      }).pipe(Effect.provide(NodeServices.layer), Effect.provide(TestClock.layer())),
    )
    expect(releases).toBe(1)
    expect(existsSync(join(output, 'opening-receipt.json'))).toBeFalse()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
