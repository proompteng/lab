import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Result, Schema } from 'effect'

import { BrokerEnvironment } from '../broker/identity'
import { makeExecutionRiskPolicy } from '../execution/risk-policy'
import { canonicalHashV1Result, sha256 } from '../hash'
import { currentEquityMarketProfile as equityMarketProfile } from '../jev/markets'
import { defaultJevProtocolDocument } from '../jev/protocol'
import { reconciledStateHash } from '../simulation-reconciliation/broker-model'
import { activeStrategyBehaviorHash, loadActiveStrategyProtocol, loadSharedJevProtocol } from '../strategy'
import { makeResearchStrategyBinding, ResearchStrategyEngine } from '../system-assessment/strategy-binding'
import { replayEntrySizingControlSchemaVersion } from '../target-planner/entry-sizing-control'
import {
  frozenFreshAnchorDefinitionSha256,
  frozenFreshAnchorEffectiveFromLocalTime,
  frozenFreshAnchorTimeZone,
  replayFreshAnchorControlSchemaVersion,
} from '../target-planner/fresh-anchor-control'
import { BacktestInputV13Schema, prepareBacktest, reproduceRegisteredJevBacktest } from './backtest'
import { controlBindingFixture } from './control-binding.test-support'
import { equityExecutionTapeFixture } from './equity-execution-tape.test-support'
import { MatchedJevReplayArm, MatchedJevReplayManifestSchema, matchedJevReplayArms } from './matched-jev-replay-binding'
import { validateBacktestSourceReceipt } from './source'

const bindControlCommand = `${import.meta.dir}/../../tools/control/bind-control-input.ts`
const bindJevReplayCommand = `${import.meta.dir}/../../tools/control/bind-jev-replay-inputs.ts`

const invokeBun = async (script: string, args: readonly string[]) => {
  const child = Bun.spawn([process.execPath, script, ...args], {
    env: { PATH: process.env['PATH'] },
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 15_000,
    killSignal: 'SIGKILL',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, exitCode }
}

const runNode = async (script: string, args: readonly string[]) => {
  const child = Bun.spawn(['node', script, ...args], {
    env: { PATH: process.env['PATH'] },
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 15_000,
    killSignal: 'SIGKILL',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, exitCode, output: `${stdout}\n${stderr}` }
}

const buildDec10PilotDirectory = async (root: string) => {
  const base = controlBindingFixture()
  const plan = JSON.parse(JSON.stringify(base.plan))
  const opening = JSON.parse(JSON.stringify(base.opening))
  const exported = JSON.parse(JSON.stringify(base.exported))
  const source = JSON.parse(JSON.stringify(base.source))

  const policy = Result.getOrThrow(
    makeExecutionRiskPolicy(
      plan.candidate.broker.accountId,
      defaultJevProtocolDocument.universe,
      BrokerEnvironment.Sandbox,
      true,
    ),
  )
  plan.candidate.riskPolicy = policy
  opening.inputs.policy = policy

  const startAt = '2026-12-10T14:30:00.000Z'
  const endAt = '2026-12-10T21:00:00.000Z'
  const observedAt = '2026-12-10T14:29:59.000Z'
  const dec10RateCard = {
    schemaVersion: 'bayn.inference-rate-card.v1' as const,
    rates: [
      {
        provider: 'typesafe' as const,
        model: 'jev-1.14.0' as const,
        currency: 'USD' as const,
        source: 'https://docs.typesafe.ai/models (bayn.jev-migration-acceptance.v2 floor)',
        effectiveFrom: '2026-12-10T00:00:00.000Z',
        effectiveUntil: '2027-02-01T00:00:00.000Z',
        inputMicrosPerMillionTokens: '42000',
        outputMicrosPerMillionTokens: '0',
      },
    ],
  }
  plan.controlTemplate.costObjective = 'KNOWN_COST_DIAGNOSTIC'
  plan.controlTemplate.backtest.allocatedDataCostPerSessionMicros = null
  plan.controlTemplate.backtest.interval = { startAt, endAt }
  plan.controlTemplate.backtest.calendar = [
    { session_open: '0400', session_close: '2000', date: '2026-12-10', open: '09:30', close: '16:00' },
    { session_open: '0400', session_close: '2000', date: '2026-12-11', open: '09:30', close: '16:00' },
  ]
  plan.controlTemplate.backtest.assetObservationAt = '2026-12-10T14:29:00.000Z'
  plan.controlTemplate.backtest.inference = {
    ...plan.controlTemplate.backtest.inference,
    costs: dec10RateCard,
    maximumCalls: 10_000,
  }

  opening.inputs.tradingDate = '2026-12-10'
  opening.inputs.observedAt = observedAt
  opening.inputs.authorityObservedAt = observedAt
  opening.inputs.authority.updatedAt = observedAt
  opening.inputs.portfolio.brokerState.account.observedAt = observedAt
  opening.inputs.portfolio.brokerState.positionsObservedAt = observedAt
  opening.inputs.portfolio.brokerState.ordersObservedAt = observedAt
  opening.inputs.portfolio.brokerState.reconciliation.reconciledAt = observedAt
  const stateHash = Result.getOrThrow(reconciledStateHash(opening.inputs.portfolio.brokerState))
  opening.inputs.portfolio.brokerState.reconciliation = {
    ...opening.inputs.portfolio.brokerState.reconciliation,
    expectedHash: stateHash,
    observedHash: stateHash,
  }
  opening.inputs.reconciliation = opening.inputs.portfolio.brokerState.reconciliation

  source.coverageStartMs = Date.parse('2026-12-10T14:00:00.000Z')
  source.coverageEndMs = Date.parse('2026-12-10T21:05:00.000Z')
  source.firstAvailableAtMs = source.coverageStartMs
  source.lastAvailableAtMs = source.coverageEndMs

  const receiptText = JSON.stringify({
    schemaVersion: 'bayn.original-capture-replay-receipt.v2',
    recordedAt: '2026-12-10T21:06:00.000Z',
    origin: source.origin,
    coverageStartMs: source.coverageStartMs,
    coverageEndMs: source.coverageEndMs,
    marketSources: source.marketSources,
    positions: source.positions,
    nativeVisiblePartitions: source.nativeVisiblePartitions,
    deliveryModel: source.deliveryModel,
    sourceDataSha256: source.dataSha256,
  })
  const planText = `${JSON.stringify(plan, null, 2)}\n`
  const openingText = `${JSON.stringify(opening, null, 2)}\n`

  writeFileSync(join(root, 'plan.json'), planText, { mode: 0o600 })
  writeFileSync(join(root, 'opening.json'), openingText, { mode: 0o600 })
  writeFileSync(join(root, 'export-manifest.json'), JSON.stringify(exported), { mode: 0o600 })
  writeFileSync(join(root, 'source.json'), JSON.stringify(source), { mode: 0o600 })
  writeFileSync(join(root, 'source-receipt.json'), receiptText, { mode: 0o600 })
  writeFileSync(join(root, 'arrivals.ndjson.gz'), new Uint8Array(), { mode: 0o600 })

  const boundDir = join(root, 'bound')
  const planSha256 = sha256(planText)
  const openingSha256 = sha256(openingText)
  const sourceReceiptSha256 = sha256(receiptText)

  // First exercise the genuine single-arm control:bind CLI verbatim.
  const bindResult = await invokeBun(bindControlCommand, [
    '--plan',
    join(root, 'plan.json'),
    '--plan-sha256',
    planSha256,
    '--opening',
    join(root, 'opening.json'),
    '--opening-sha256',
    openingSha256,
    '--export',
    root,
    '--source-receipt-sha256',
    sourceReceiptSha256,
    '--output',
    boundDir,
  ])
  if (bindResult.exitCode !== 0) throw new Error(`control:bind failed: ${bindResult.stderr}`)

  const bindingText = readFileSync(join(boundDir, 'binding.json'), 'utf8')
  const bindingSha256 = sha256(bindingText)

  const protocol = Result.getOrThrow(loadSharedJevProtocol())
  const strategyBinding = Result.getOrThrow(
    makeResearchStrategyBinding({ engine: ResearchStrategyEngine.Jev, parameters: protocol }),
  )
  const spec = {
    schemaVersion: 'bayn.matched-jev-replay-spec.v1',
    strategyBinding,
    build: plan.controlTemplate.backtest.build,
    inferenceRateCard: dec10RateCard,
    scenario: {
      marketSources: source.marketSources,
      usesEquityExecutionTape: true,
      assumptions: plan.controlTemplate.backtest.assumptions,
      cadence: plan.controlTemplate.backtest.cadence,
      fractionalTrading: plan.controlTemplate.backtest.fractionalTrading,
      inferenceMode: 'measured-providers',
      maximumCalls: 10_000,
      jevInstructionsHash: plan.controlTemplate.backtest.jevInstructionsHash,
    },
    entrySizingControl: {
      schemaVersion: replayEntrySizingControlSchemaVersion,
      timeZone: 'America/New_York',
      sessions: [{ sessionDate: '2026-12-10', effectiveFromLocalTime: '12:00:00.000', scalePpm: 845_829 }],
    },
    freshAnchorControl: {
      schemaVersion: replayFreshAnchorControlSchemaVersion,
      definitionSha256: frozenFreshAnchorDefinitionSha256,
      timeZone: frozenFreshAnchorTimeZone,
      effectiveFromLocalTime: frozenFreshAnchorEffectiveFromLocalTime,
      sessions: ['2026-12-10'],
    },
  }
  const specText = `${JSON.stringify(spec, null, 2)}\n`
  const specSha256 = sha256(specText)
  writeFileSync(join(root, 'spec.json'), specText, { mode: 0o600 })

  const tape = equityExecutionTapeFixture(
    { startAt, endAt },
    equityMarketProfile.universe.map((symbol, index) => ({
      kind: 'quote',
      symbol,
      at: `2026-12-10T14:30:00.${String(index + 1).padStart(9, '0')}Z`,
      bid: 100,
      ask: 100.01,
      bidSize: 100,
      askSize: 100,
    })),
  )
  const tapePath = join(root, 'equity-execution-tape.ndjson.gz')
  writeFileSync(tapePath, tape.bytes, { mode: 0o600 })

  const output = join(root, 'matched-arms')
  const args = [
    '--bound',
    boundDir,
    '--binding-sha256',
    bindingSha256,
    '--plan',
    join(root, 'plan.json'),
    '--plan-sha256',
    planSha256,
    '--opening',
    join(root, 'opening.json'),
    '--opening-sha256',
    openingSha256,
    '--source-receipt',
    join(root, 'source-receipt.json'),
    '--source-receipt-sha256',
    sourceReceiptSha256,
    '--spec',
    join(root, 'spec.json'),
    '--spec-sha256',
    specSha256,
    '--equity-execution-tape',
    tapePath,
    '--equity-execution-tape-sha256',
    tape.reference.sha256,
    '--output',
    output,
  ]

  return {
    plan,
    opening,
    boundDir,
    tapePath,
    tapeSha256: tape.reference.sha256,
    sourceReceiptSha256,
    output,
    args,
  }
}

test('matched Jev replay binding CLI requires no credentials for help and rejects unpaired flags', async () => {
  const help = await invokeBun(bindJevReplayCommand, ['--help'])
  expect(help.exitCode).toBe(0)
  expect(help.stdout).toContain('--binding-sha256')
  expect(help.stdout).toContain('--equity-execution-tape-sha256')
  expect(help.stderr).toBe('')

  const unpaired = await invokeBun(bindJevReplayCommand, ['--equity-execution-tape', '/tmp/tape.ndjson.gz'])
  expect(unpaired.exitCode).not.toBe(0)
  expect(unpaired.stderr).toContain('Usage: bun run control:bind-jev-replay')
})

test('CLI materializes all three v13 arms accepted by the compiled native bayn-backtest executable and preserves atomic retry semantics', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bayn-matched-jev-cli-'))
  try {
    const setup = await buildDec10PilotDirectory(root)

    // 1. A tampered pin fails closed without creating the output directory, so retrying to the same output succeeds.
    const badArgs = setup.args.map((arg, index) => (setup.args[index - 1] === '--spec-sha256' ? '0'.repeat(64) : arg))
    const failed = await invokeBun(bindJevReplayCommand, badArgs)
    expect(failed.exitCode).not.toBe(0)
    expect(failed.stderr).toContain('Input hash differs')
    expect(existsSync(setup.output)).toBeFalse()

    // 2. Retrying the exact same output path with valid pins succeeds cleanly.
    const run = await invokeBun(bindJevReplayCommand, setup.args)
    expect(run.exitCode).toBe(0)
    const summary = JSON.parse(run.stdout)
    expect(summary.outputPath).toBe(setup.output)
    expect(statSync(setup.output).mode & 0o777).toBe(0o700)
    expect(existsSync(join(setup.output, 'manifest.json.tmp'))).toBeFalse()

    const manifestText = readFileSync(join(setup.output, 'manifest.json'), 'utf8')
    expect(summary.manifestSha256).toBe(sha256(manifestText))
    const manifest = Schema.decodeUnknownSync(MatchedJevReplayManifestSchema)(JSON.parse(manifestText))
    expect(manifest.scope).toBe('OFFLINE_REPLAY_INPUT_MATERIALIZATION_ONLY')
    expect(manifest.qualification).toBe('NOT_ASSESSED')
    expect(manifest.promotionAuthority).toBe('NONE')
    expect(manifest.allocatedDataCostPerSessionMicros).toBeNull()
    expect(manifest.operatingExpensesStatus).toBe('UNKNOWN')
    expect(manifest.upstream.equityExecutionTape?.sha256).toBe(setup.tapeSha256)

    for (const file of ['jev.json', 'incumbent-jev.json', 'size-only-jev.json', 'manifest.json']) {
      expect(statSync(join(setup.output, file)).mode & 0o777).toBe(0o600)
    }

    // 3. Re-running against an existing published output refuses overwrite and leaves bytes untouched.
    const repeated = await invokeBun(bindJevReplayCommand, setup.args)
    expect(repeated.exitCode).not.toBe(0)
    expect(repeated.stderr).toContain('Binding output already exists')
    expect(readFileSync(join(setup.output, 'manifest.json'), 'utf8')).toBe(manifestText)

    // 4. Compile the real native bayn-backtest executable with embedded production build defines and verify it accepts all 3 arms + SIP tape.
    const compileDir = join(root, 'compiled')
    symlinkSync(join(import.meta.dir, '../../node_modules'), join(root, 'node_modules'), 'dir')
    const activeProtocol = Result.getOrThrow(loadActiveStrategyProtocol())
    const activeParameterHash = Result.getOrThrow(canonicalHashV1Result(activeProtocol))
    const baseBuild = setup.plan.controlTemplate.backtest.build
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, '../backtest-command.ts')],
      target: 'node',
      outdir: compileDir,
      naming: 'backtest-command.mjs',
      external: ['tigerbeetle-node', '@platformatic/kafka'],
      define: {
        __BAYN_BUILD_SOURCE_REVISION__: JSON.stringify(baseBuild.sourceRevision),
        __BAYN_BUILD_IMAGE_REPOSITORY__: JSON.stringify(baseBuild.imageRepository),
        __BAYN_BUILD_STRATEGY_BEHAVIOR_HASH__: JSON.stringify(activeStrategyBehaviorHash),
        __BAYN_BUILD_STRATEGY_PARAMETER_HASH__: JSON.stringify(activeParameterHash),
      },
    })
    if (!built.success) throw new AggregateError(built.logs, 'Compiled backtest-command failed to build')
    const compiledBacktest = join(compileDir, 'backtest-command.mjs')

    const sourceReceipt = Result.getOrThrow(
      validateBacktestSourceReceipt(readFileSync(join(root, 'source-receipt.json'), 'utf8'), setup.sourceReceiptSha256),
    )
    const sharedProtocol = Result.getOrThrow(loadSharedJevProtocol())

    for (const arm of matchedJevReplayArms) {
      const armMeta = manifest.arms[arm]
      const armPath = join(setup.output, armMeta.file)
      const armText = readFileSync(armPath, 'utf8')
      expect(sha256(armText)).toBe(armMeta.fileSha256)
      const parsedArm = JSON.parse(armText)
      expect(parsedArm.allocatedDataCostPerSessionMicros).toBeNull()
      expect(parsedArm.openingCashMicros).toBe(setup.opening.inputs.portfolio.brokerState.account.cashMicros)
      expect(parsedArm.retainedOpeningRisk.peakEquityMicros).toBe(setup.opening.inputs.peakEquityMicros)

      // Directly verify each emitted file on disk passes native v13 decoding, prepareBacktest, and reproduceRegisteredJevBacktest.
      const decodedArm = Schema.decodeUnknownSync(BacktestInputV13Schema)(parsedArm)
      const prepared = Result.getOrThrow(prepareBacktest(decodedArm, sourceReceipt))
      const reproduced = Result.getOrThrow(reproduceRegisteredJevBacktest(decodedArm, sourceReceipt, sharedProtocol))
      expect(prepared.runId).toBe(armMeta.runId)
      expect(reproduced.runId).toBe(armMeta.runId)
      expect(prepared.input.allocatedDataCostPerSessionMicros).toBeNull()

      // Passes source receipt verification, embedded-build prepareBacktest, and whole-file SIP tape verification, reaching DB config.
      const exec = await runNode(compiledBacktest, [
        '--input',
        armPath,
        '--arrivals',
        join(root, 'arrivals.ndjson.gz'),
        '--source-receipt',
        join(root, 'source-receipt.json'),
        '--source-receipt-sha256',
        setup.sourceReceiptSha256,
        '--output',
        join(root, `run-${arm}`),
        '--equity-execution-tape',
        setup.tapePath,
      ])
      expect(exec.exitCode).toBe(1)
      expect(exec.output).toContain('BAYN_BACKTEST_POSTGRES_URL')
    }

    // Tampering with the candidate fresh-anchor definition hash is rejected by compiled bayn-backtest before DB config.
    const tamperedArm = JSON.parse(readFileSync(join(setup.output, 'jev.json'), 'utf8'))
    tamperedArm.freshAnchorControl.definitionSha256 = '0'.repeat(64)
    const tamperedPath = join(root, 'tampered-jev.json')
    writeFileSync(tamperedPath, JSON.stringify(tamperedArm), { mode: 0o600 })
    const tamperedExec = await runNode(compiledBacktest, [
      '--input',
      tamperedPath,
      '--arrivals',
      join(root, 'arrivals.ndjson.gz'),
      '--source-receipt',
      join(root, 'source-receipt.json'),
      '--source-receipt-sha256',
      setup.sourceReceiptSha256,
      '--output',
      join(root, 'run-tampered'),
      '--equity-execution-tape',
      setup.tapePath,
    ])
    expect(tamperedExec.exitCode).toBe(1)
    expect(tamperedExec.output).not.toContain('BAYN_BACKTEST_POSTGRES_URL')
    expect(manifest.arms[MatchedJevReplayArm.Candidate].hasFreshAnchorControl).toBeTrue()
    expect(manifest.arms[MatchedJevReplayArm.Incumbent].hasFreshAnchorControl).toBeFalse()
    expect(manifest.arms[MatchedJevReplayArm.Incumbent].hasEntrySizingControl).toBeFalse()
    expect(manifest.arms[MatchedJevReplayArm.SizeOnly].hasEntrySizingControl).toBeTrue()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 45_000)

test.each([
  'binding',
  'bound-input',
  'plan',
  'opening',
  'source-receipt',
  'spec',
  'tape-digest',
  'tape-missing-symbol',
] as const)(
  'tampered %s cannot publish matched replay outputs',
  async (fault) => {
    const root = mkdtempSync(join(tmpdir(), `bayn-matched-jev-tamper-${fault}-`))
    try {
      const setup = await buildDec10PilotDirectory(root)
      let args = setup.args
      if (fault === 'binding') writeFileSync(join(setup.boundDir, 'binding.json'), '{}\n')
      else if (fault === 'bound-input') writeFileSync(join(setup.boundDir, 'input.json'), '{}\n')
      else if (fault === 'plan') writeFileSync(join(root, 'plan.json'), '{}\n')
      else if (fault === 'opening') writeFileSync(join(root, 'opening.json'), '{}\n')
      else if (fault === 'source-receipt') writeFileSync(join(root, 'source-receipt.json'), '{}\n')
      else if (fault === 'spec') writeFileSync(join(root, 'spec.json'), '{}\n')
      else if (fault === 'tape-digest') writeFileSync(setup.tapePath, new Uint8Array([1, 2, 3]))
      else if (fault === 'tape-missing-symbol') {
        const incomplete = equityExecutionTapeFixture(
          { startAt: '2026-12-10T14:30:00.000Z', endAt: '2026-12-10T21:00:00.000Z' },
          [
            {
              kind: 'quote',
              symbol: 'AAPL',
              at: '2026-12-10T14:30:00.000000001Z',
              bid: 100,
              ask: 100.01,
              bidSize: 100,
              askSize: 100,
            },
          ],
        )
        writeFileSync(setup.tapePath, incomplete.bytes, { mode: 0o600 })
        args = setup.args.map((arg, index) =>
          setup.args[index - 1] === '--equity-execution-tape-sha256' ? incomplete.reference.sha256 : arg,
        )
      }
      const result = await invokeBun(bindJevReplayCommand, args)
      expect(result.exitCode).not.toBe(0)
      expect(existsSync(setup.output)).toBeFalse()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  25_000,
)
