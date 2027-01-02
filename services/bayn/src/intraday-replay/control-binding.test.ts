import { expect, test } from 'bun:test'
import { Result, Schema } from 'effect'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import { AccountStatus, Authority } from '../execution/contracts'
import {
  makeExecutionRiskPolicy,
  makeV7PaperExecutionRiskPolicy,
  makeV8PaperExecutionRiskPolicy,
} from '../execution/risk-policy'
import { canonicalHashV1Result, sha256 } from '../hash'
import {
  candidateJevProtocolV59Document,
  activeJevProtocolDocument,
  jevBehaviorHash,
  jevBehaviorHashForProtocol,
} from '../jev/protocol'
import { nativeArrivalCaptureId } from '../market-data/streaming/native-arrival'
import { validateBacktestSourceReceipt } from './source'
import { prepareControlStudy } from './control-study'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { bindControlStudyInput, bindControlStudyOpeningRisk, ControlStudyOpeningSchema } from './control-binding'
import { controlBindingFixture } from './control-binding.test-support'
import { replayEntrySizingControlSchemaVersion } from '../target-planner/entry-sizing-control'
import {
  frozenFreshAnchorDefinitionSha256,
  frozenFreshAnchorEffectiveFromLocalTime,
  frozenFreshAnchorTimeZone,
  replayFreshAnchorControlSchemaVersion,
} from '../target-planner/fresh-anchor-control'

const bindFixture = (
  plan: unknown,
  opening: unknown,
  exported: unknown,
  source: unknown,
  receipt: Parameters<typeof bindControlStudyInput>[4],
) => bindControlStudyInput(plan, JSON.stringify(opening), exported, source, receipt)

test('a prior-session cash debit carries into risk without subtracting it again from opening cash', () => {
  const { plan, opening, exported, source, receipt } = controlBindingFixture()
  const dayStartEquityMicros = String(BigInt(opening.inputs.dayStartEquityMicros) + 1_140_000n)
  const posted = { ...opening, inputs: { ...opening.inputs, dayStartEquityMicros }, postedCashFeesMicros: '1140000' }
  const input = Result.getOrThrow(bindFixture(plan, posted, exported, source, receipt))
  const cash = opening.inputs.portfolio.brokerState.account.cashMicros
  expect(input.backtest.openingCashMicros).toBe(cash)
  expect(input.backtest.retainedOpeningRisk).toMatchObject({
    dayStartEquityMicros,
    postedCashFeesMicros: '1140000',
    peakEquityMicros: opening.inputs.peakEquityMicros,
    evidenceSha256: sha256(JSON.stringify(posted)),
    dailyTradedNotionalMicros: '0',
  })
  const prepared = Result.getOrThrow(prepareControlStudy(input, receipt))
  expect(prepared.prepared.openingRisk?.firstSession).toEqual({
    date: opening.inputs.tradingDate,
    dayStartEquityMicros,
  })
  for (const postedCashFeesMicros of ['0', '-1140000', '1139999', '1140001', undefined]) {
    expect(
      Result.isFailure(bindFixture(plan, { ...posted, postedCashFeesMicros }, exported, source, receipt)),
    ).toBeTrue()
  }
  expect(
    Result.isFailure(
      bindFixture(
        {
          ...plan,
          controlTemplate: {
            ...plan.controlTemplate,
            backtest: { ...plan.controlTemplate.backtest, retainedOpeningRisk: input.backtest.retainedOpeningRisk },
          },
        },
        posted,
        exported,
        source,
        receipt,
      ),
    ),
  ).toBeTrue()
  expect(
    Result.isFailure(
      prepareControlStudy(
        { ...input, backtest: { ...input.backtest, openingCashMicros: dayStartEquityMicros } },
        receipt,
      ),
    ),
  ).toBeTrue()
})

test('binding inherits native cash and the used drawdown without pricing unknown costs at zero', () => {
  const { plan, opening, exported, source, receipt } = controlBindingFixture()
  const input = Result.getOrThrow(bindFixture(plan, opening, exported, source, receipt))
  expect(input.backtest.openingCashMicros).toBe(opening.inputs.portfolio.brokerState.account.cashMicros)
  expect(input.openingPeakEquityMicros).toBe(opening.inputs.peakEquityMicros)
  expect(input.riskEnvironment).toBe(BrokerEnvironment.Sandbox)
  expect(input.backtest.allocatedDataCostPerSessionMicros).toBeNull()
  expect(input.backtest.assumptions).toEqual(plan.controlTemplate.backtest.assumptions)
})

test('direct paired control replay inherits and enforces retained opening risk', () => {
  const { plan, opening, exported, source, receipt } = controlBindingFixture()
  const { riskPolicy: _boundPolicy, ...bound } = Result.getOrThrow(
    bindFixture(plan, opening, exported, source, receipt),
  )
  const currentPolicy = plan.candidate.riskPolicy
  const policy = {
    ...currentPolicy,
    schemaVersion: 'bayn.execution-risk-policy.v5' as const,
    maxGrossExposureMicros: '100000000000',
    maxDailyTradedNotionalMicros: null,
  }
  const input = {
    ...bound,
    backtest: {
      ...bound.backtest,
      retainedOpeningRisk: {
        accountId: policy.accountId,
        policyHash: Result.getOrThrow(canonicalHashV1Result(policy)),
        evidenceSha256: sha256('retained opening'),
        observedAt: opening.inputs.observedAt,
        dayStartEquityMicros: opening.inputs.dayStartEquityMicros,
        peakEquityMicros: opening.inputs.peakEquityMicros,
        dailyTradedNotionalMicros: opening.dailyTradedNotionalMicros,
      },
    },
  }
  const study = Result.getOrThrow(prepareControlStudy(input, receipt))
  expect(study.risk).toEqual({ ...policy, accountId: study.prepared.identity.accountId })
  expect(Result.isSuccess(prepareControlStudy({ ...input, riskPolicy: policy }, receipt))).toBe(true)
  expect(Result.isFailure(prepareControlStudy({ ...input, riskPolicy: currentPolicy }, receipt))).toBe(true)
  expect(
    Result.isFailure(
      prepareControlStudy({ ...input, openingPeakEquityMicros: input.backtest.openingCashMicros }, receipt),
    ),
  ).toBe(true)
})

test.each(['retained-v4', 'retained-v5', 'current'] as const)(
  'binding and preparation preserve the exact %s sandbox policy',
  (version) => {
    const { plan, opening, exported, source, receipt } = controlBindingFixture()
    const policy =
      version === 'current'
        ? plan.candidate.riskPolicy
        : version === 'retained-v5'
          ? {
              ...plan.candidate.riskPolicy,
              schemaVersion: 'bayn.execution-risk-policy.v5' as const,
              maxGrossExposureMicros: '100000000000',
              maxDailyTradedNotionalMicros: null,
            }
          : {
              ...plan.candidate.riskPolicy,
              schemaVersion: 'bayn.execution-risk-policy.v4' as const,
              maxGrossExposureMicros: '100000000000',
              maxDailyTradedNotionalMicros: '1000000000000',
            }
    const bound = Result.getOrThrow(
      bindFixture(
        { ...plan, candidate: { ...plan.candidate, riskPolicy: policy } },
        { ...opening, inputs: { ...opening.inputs, policy } },
        exported,
        source,
        receipt,
      ),
    )
    expect(bound.riskPolicy).toEqual(policy)
    const prepared = Result.getOrThrow(prepareControlStudy(bound, receipt))
    expect(prepared.risk).toEqual({ ...policy, accountId: prepared.prepared.identity.accountId })
    expect(Result.isFailure(prepareControlStudy({ ...bound, riskEnvironment: BrokerEnvironment.Live }, receipt))).toBe(
      true,
    )
    const changedPolicy = { ...policy, maxOrderNotionalMicros: '1' }
    expect(Result.isFailure(prepareControlStudy({ ...bound, riskPolicy: changedPolicy }, receipt))).toBe(true)
    expect(
      Result.isFailure(
        bindFixture(
          { ...plan, controlTemplate: { ...plan.controlTemplate, riskPolicy: changedPolicy } },
          opening,
          exported,
          source,
          receipt,
        ),
      ),
    ).toBe(true)
  },
)

test.each([
  { recorded: '0', declared: '0', admissible: true },
  { recorded: '1', declared: '0', admissible: false },
  { recorded: '0', declared: '1', admissible: false },
  { recorded: '1', declared: '1', admissible: false },
])(
  'v2 opening turnover preserves recorded $recorded micros against declared $declared',
  ({ recorded, declared, admissible }) => {
    const { plan, opening, exported, source, receipt } = controlBindingFixture()
    const current = {
      ...opening,
      dailyTradedNotionalMicros: declared,
      inputs: {
        ...opening.inputs,
        schemaVersion: 'bayn.account-protection-inputs.v2',
        dailyTradedNotionalMicros: recorded,
      },
    }
    expect(Schema.is(ControlStudyOpeningSchema)(current)).toBeTrue()
    const result = bindFixture(plan, current, exported, source, receipt)
    expect(Result.isSuccess(result)).toBe(admissible)
    if (Result.isFailure(result)) expect(String(result.failure.cause)).toContain('used daily turnover')
  },
)

test.each([
  ['different physical build', ['opening', 'build', 'sourceRevision'], 'f'.repeat(40)],
  [
    'different account',
    ['opening', 'broker'],
    Result.getOrThrow(
      makeBrokerIdentity({
        schemaVersion: 'bayn.broker-identity.v2',
        provider: BrokerProvider.Alpaca,
        environment: BrokerEnvironment.Sandbox,
        accountId: 'other',
      }),
    ),
  ],
  ['different request', ['opening', 'requestHash'], sha256('other request')],
  ['different authority', ['opening', 'inputs', 'authority', 'generationHash'], sha256('other authority')],
  ['changed risk limits', ['opening', 'inputs', 'policy', 'maxDrawdownMicros'], '20000000000'],
  ['used daily turnover', ['opening', 'dailyTradedNotionalMicros'], '1'],
  ['a researcher-chosen balance', ['plan', 'controlTemplate', 'backtest', 'openingCashMicros'], '100000000000'],
  [
    'a non-session initial cut',
    ['plan', 'controlTemplate', 'backtest', 'interval', 'startAt'],
    '2026-09-04T13:29:00.000Z',
  ],
  ['used daily loss', ['opening', 'inputs', 'dayStartEquityMicros'], '100000000001'],
  ['stale opening', ['opening', 'inputs', 'observedAt'], '2026-09-04T13:24:59.000Z'],
  ['future opening', ['opening', 'inputs', 'observedAt'], '2026-09-04T13:30:00.001Z'],
  ['unverified accounting', ['opening', 'inputs', 'accountingExact'], false],
  ['unresolved mutation', ['opening', 'inputs', 'unknownMutationCount'], 1],
  ['OBSERVE authority', ['opening', 'inputs', 'authority', 'effective'], Authority.Observe],
  ['changed export', ['exported', 'finalChunkHash'], sha256('other chunk')],
  ['forged coverage', ['source', 'coverageEndMs'], Date.parse('2026-09-04T14:00:00Z')],
] as const)('binding rejects %s', (_name, path, value) => {
  const original = controlBindingFixture()
  // Fault injection deliberately crosses the external JSON boundary.
  const x = JSON.parse(JSON.stringify(original))
  expect(Result.isSuccess(bindFixture(x.plan, x.opening, x.exported, x.source, original.receipt))).toBeTrue()
  let parent = x
  for (const key of path.slice(0, -1)) parent = parent[key]
  const key = path.at(-1)
  if (key === undefined) throw new Error('Fault path is missing')
  parent[key] = value
  expect(Result.isFailure(bindFixture(x.plan, x.opening, x.exported, x.source, original.receipt))).toBeTrue()
})

const rehashOpeningState = (opening: ReturnType<typeof controlBindingFixture>['opening']) => {
  const state = opening.inputs.portfolio.brokerState
  const digest = Result.getOrThrow(reconciledStateHash(state))
  state.reconciliation = { ...state.reconciliation, expectedHash: digest, observedHash: digest }
  opening.inputs.reconciliation = state.reconciliation
}

test.each(['restricted account', 'restricted buying power'] as const)('exact native state still rejects %s', (kind) => {
  const x = controlBindingFixture()
  const account = x.opening.inputs.portfolio.brokerState.account
  if (kind === 'restricted account') account.status = AccountStatus.Restricted
  else account.buyingPowerMicros = '1'
  rehashOpeningState(x.opening)
  expect(Schema.is(ControlStudyOpeningSchema)(x.opening)).toBeTrue()
  const result = bindFixture(x.plan, x.opening, x.exported, x.source, x.receipt)
  if (Result.isSuccess(result)) throw new Error('Restricted native capital must not bind')
  expect(String(result.failure.cause)).toContain(
    kind === 'restricted account' ? 'exact native accounting' : 'buying power',
  )
})

test('the first regular open uses the native strict broker-state age boundary', () => {
  for (const expired of [false, true]) {
    const x = controlBindingFixture()
    const inputs = x.opening.inputs
    const at = new Date(
      Date.parse(x.plan.controlTemplate.backtest.interval.startAt) -
        inputs.policy.maxBrokerStateAgeMs +
        (expired ? 0 : 1),
    ).toISOString()
    inputs.observedAt = at
    inputs.authorityObservedAt = at
    inputs.authority.updatedAt = at
    inputs.portfolio.brokerState.account.observedAt = at
    inputs.portfolio.brokerState.positionsObservedAt = at
    inputs.portfolio.brokerState.ordersObservedAt = at
    inputs.portfolio.brokerState.reconciliation.reconciledAt = at
    rehashOpeningState(x.opening)
    expect(Schema.is(ControlStudyOpeningSchema)(x.opening)).toBeTrue()
    const result = bindFixture(x.plan, x.opening, x.exported, x.source, x.receipt)
    expect(Result.isFailure(result)).toBe(expired)
    if (Result.isFailure(result)) expect(String(result.failure.cause)).toContain('fresh at the first session boundary')
  }
})

test('mechanical control studies reject replay entrySizingControl', () => {
  const { plan, opening, exported, source, receipt } = controlBindingFixture()
  const entrySizingControl = {
    schemaVersion: replayEntrySizingControlSchemaVersion,
    timeZone: 'America/New_York',
    sessions: [{ sessionDate: '2026-09-04', effectiveFromLocalTime: '12:00:00.000', scalePpm: 845_829 }],
  } as const
  const bound = Result.getOrThrow(bindFixture(plan, opening, exported, source, receipt))
  expect(
    Result.isFailure(
      bindFixture(
        {
          ...plan,
          controlTemplate: {
            ...plan.controlTemplate,
            backtest: { ...plan.controlTemplate.backtest, entrySizingControl },
          },
        },
        opening,
        exported,
        source,
        receipt,
      ),
    ),
  ).toBe(true)
  expect(
    Result.isFailure(prepareControlStudy({ ...bound, backtest: { ...bound.backtest, entrySizingControl } }, receipt)),
  ).toBe(true)
})

test('mechanical control studies reject replay freshAnchorControl', () => {
  const { plan, opening, exported, source, receipt } = controlBindingFixture()
  const freshAnchorControl = {
    schemaVersion: replayFreshAnchorControlSchemaVersion,
    definitionSha256: frozenFreshAnchorDefinitionSha256,
    timeZone: frozenFreshAnchorTimeZone,
    effectiveFromLocalTime: frozenFreshAnchorEffectiveFromLocalTime,
    sessions: ['2026-09-04'],
  } as const
  const bound = Result.getOrThrow(bindFixture(plan, opening, exported, source, receipt))
  expect(
    Result.isFailure(
      bindFixture(
        {
          ...plan,
          controlTemplate: {
            ...plan.controlTemplate,
            backtest: { ...plan.controlTemplate.backtest, freshAnchorControl },
          },
        },
        opening,
        exported,
        source,
        receipt,
      ),
    ),
  ).toBe(true)
  expect(
    Result.isFailure(prepareControlStudy({ ...bound, backtest: { ...bound.backtest, freshAnchorControl } }, receipt)),
  ).toBe(true)
})

test('v60 control binding accepts only V8 Sandbox policy and rejects V7, v6, Live, and V8 on v59/v50', () => {
  const base = controlBindingFixture()
  const accountId = base.plan.candidate.broker.accountId
  const universe = activeJevProtocolDocument.universe
  const v8 = Result.getOrThrow(makeV8PaperExecutionRiskPolicy(accountId, universe))
  const v7 = Result.getOrThrow(makeV7PaperExecutionRiskPolicy(accountId, universe))
  const v6 = Result.getOrThrow(makeExecutionRiskPolicy(accountId, universe, BrokerEnvironment.Sandbox))
  const v4Live = Result.getOrThrow(makeExecutionRiskPolicy(accountId, universe, BrokerEnvironment.Live))
  const v60Build = {
    ...base.plan.controlTemplate.backtest.build,
    strategyBehaviorHash: jevBehaviorHashForProtocol(activeJevProtocolDocument),
    strategyParameterHash: Result.getOrThrow(canonicalHashV1Result(activeJevProtocolDocument)),
  }
  const v59Build = {
    ...base.plan.controlTemplate.backtest.build,
    strategyBehaviorHash: jevBehaviorHash,
    strategyParameterHash: Result.getOrThrow(canonicalHashV1Result(candidateJevProtocolV59Document)),
  }
  const withBuildAndPolicy = (
    build: typeof v60Build,
    policy: typeof v8 | typeof v7 | typeof v6 | typeof v4Live,
    environment: BrokerEnvironment = BrokerEnvironment.Sandbox,
  ) => {
    const broker = Result.getOrThrow(
      makeBrokerIdentity({
        schemaVersion: 'bayn.broker-identity.v2',
        provider: BrokerProvider.Alpaca,
        environment,
        accountId,
      }),
    )
    const epoch = {
      ...base.exported.epoch,
      build: { ...build, verification: 'embedded' as const },
    }
    epoch.captureId = Result.getOrThrow(nativeArrivalCaptureId(epoch.build, epoch.bootstrap, epoch.sources))
    const exported = { ...base.exported, epoch }
    const source = {
      ...base.source,
      deliveryModel: {
        ...base.source.deliveryModel,
        captureId: epoch.captureId,
        exportManifestHash: Result.getOrThrow(canonicalHashV1Result(exported)),
      },
    }
    const receiptText = JSON.stringify({
      ...JSON.parse(base.receiptText),
      deliveryModel: source.deliveryModel,
    })
    const receipt = Result.getOrThrow(validateBacktestSourceReceipt(receiptText, sha256(receiptText)))
    return {
      plan: {
        ...base.plan,
        candidate: { ...base.plan.candidate, broker, riskPolicy: policy },
        controlTemplate: {
          ...base.plan.controlTemplate,
          riskEnvironment: environment,
          backtest: { ...base.plan.controlTemplate.backtest, build },
        },
      },
      opening: {
        ...base.opening,
        broker,
        build,
        inputs: { ...base.opening.inputs, policy },
      },
      exported,
      source,
      receipt,
    }
  }

  // Positive: v60 + V8 Sandbox binds end-to-end and prepares V8 risk for replay.
  const v60Valid = withBuildAndPolicy(v60Build, v8, BrokerEnvironment.Sandbox)
  const boundV60 = Result.getOrThrow(
    bindFixture(v60Valid.plan, v60Valid.opening, v60Valid.exported, v60Valid.source, v60Valid.receipt),
  )
  expect(boundV60.riskPolicy).toEqual(v8)
  const preparedV60 = Result.getOrThrow(prepareControlStudy(boundV60, v60Valid.receipt))
  expect(preparedV60.risk).toEqual({ ...v8, accountId: preparedV60.prepared.identity.accountId })

  // Negatives: v60 rejects V7, v6, and Live.
  for (const [policy, env] of [
    [v7, BrokerEnvironment.Sandbox],
    [v6, BrokerEnvironment.Sandbox],
    [v8, BrokerEnvironment.Live],
    [v4Live, BrokerEnvironment.Live],
  ] as const) {
    const bad = withBuildAndPolicy(v60Build, policy, env)
    expect(Result.isFailure(bindFixture(bad.plan, bad.opening, bad.exported, bad.source, bad.receipt))).toBe(true)
  }

  // v59 accepts V7 Sandbox in bindControlStudyOpeningRisk and rejects V8 and Live.
  const v59Valid = withBuildAndPolicy(v59Build, v7, BrokerEnvironment.Sandbox)
  expect(
    Result.getOrThrow(
      bindControlStudyOpeningRisk(
        Schema.decodeUnknownSync(ControlStudyOpeningSchema)(v59Valid.opening),
        v59Valid.plan.candidate,
        v59Build,
        sha256(JSON.stringify(v59Valid.opening)),
        v59Valid.plan.controlTemplate.backtest.interval.startAt,
      ),
    ).nativePolicy,
  ).toEqual(v7)
  const v59WithV8 = withBuildAndPolicy(v59Build, v8, BrokerEnvironment.Sandbox)
  expect(
    Result.isFailure(
      bindFixture(v59WithV8.plan, v59WithV8.opening, v59WithV8.exported, v59WithV8.source, v59WithV8.receipt),
    ),
  ).toBe(true)
  const v59Live = withBuildAndPolicy(v59Build, v7, BrokerEnvironment.Live)
  expect(
    Result.isFailure(bindFixture(v59Live.plan, v59Live.opening, v59Live.exported, v59Live.source, v59Live.receipt)),
  ).toBe(true)

  // v50 rejects V8.
  const v50WithV8 = withBuildAndPolicy(base.plan.controlTemplate.backtest.build, v8, BrokerEnvironment.Sandbox)
  expect(
    Result.isFailure(
      bindFixture(v50WithV8.plan, v50WithV8.opening, v50WithV8.exported, v50WithV8.source, v50WithV8.receipt),
    ),
  ).toBe(true)
})
