import { expect, test } from 'bun:test'
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { NodeServices } from '@effect/platform-node'
import {
  Cause,
  ConfigProvider,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Redacted,
  Result,
  Schema,
  Sink,
  Stream,
} from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { TestClock } from 'effect/testing'

import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { Authority, makeResearchCapitalGrantGenerationResult } from '../execution/contracts'
import { legacyAuthorityGenerationV3SchemaVersion } from '../execution/legacy-wire'
import { canonicalHashV1Result, sha256 } from '../hash'
import {
  BacktestInputV13Schema,
  backtestBrokerEvidenceConfig,
  backtestComparisonInput,
  reproduceRegisteredJevBacktest,
} from '../intraday-replay/backtest'
import { makeReplayBrokerCheckpoint } from '../intraday-replay/broker-checkpoint'
import { controlBindingFixture } from '../intraday-replay/control-binding.test-support'
import { compressedControlFixture } from '../intraday-replay/control-study.test-support'
import { readEquityExecutionTape } from '../intraday-replay/equity-execution-tape'
import { equityExecutionTapeFixture } from '../intraday-replay/equity-execution-tape.test-support'
import { createReplayLedger } from '../intraday-replay/ledger'
import { nativeReplayStrategyManifest } from '../intraday-replay/native-policy'
import { makeReplayResearchMandate } from '../intraday-replay/runtime'
import { JevResearchPolicy } from '../jev/acceptance'
import { jevInstructions } from '../jev/instructions'
import { currentEquityMarketProfile } from '../jev/markets'
import { defaultJevProtocolDocument, type JevProtocol } from '../jev/protocol'
import { OperatingCostCategory, OperatingCostCoverage } from '../operating-costs'
import { strictParseOptions } from '../schemas'
import {
  ReplayEntrySizingControlSchema,
  replayEntrySizingControlSchemaVersion,
} from '../target-planner/entry-sizing-control'
import { replayRateCardFixture } from '../testing/inference-rate-card.test-support'
import { currentJevReplayFixture } from '../testing/retained-replay-fixture'
import { qualificationCalendar } from './calendar'
import { costAttributionRule } from './cost-attribution'
import {
  ReplayContainerInspectionSchema,
  observeSizingReplayExecution,
  type SizingReplayObservationTarget,
} from './replay-execution'
import { ReplayImagePlatform } from './replay-image-platform'
import { assessObservedSizingResearch, readSizingReplayObservationInput } from './sizing-replay-observation'
import { assessSizingResearch, type SizingPolicy } from './sizing-research'
import { makeResearchStrategyBinding, ResearchStrategyEngine } from './strategy-binding'

const { Candidate, Incumbent } = JevResearchPolicy
const SizeOnly = 'SIZE_ONLY_JEV'
const policies = [Candidate, Incumbent, SizeOnly] as const
const hash = (value: unknown) => Result.getOrThrow(canonicalHashV1Result(value))

interface MockImageArchive {
  readonly repository: string
  readonly imageDigest: string
  readonly manifestDigest: string
  readonly configDigest: string
  readonly executableSha256: string
  readonly indexBytes: Uint8Array
  readonly manifestBytes: Uint8Array
  readonly configBytes: Uint8Array
  readonly archiveBytes: Uint8Array
}

interface MockContainerRecord {
  readonly policy: SizingPolicy
  readonly containerId: string
  readonly platform: ReplayImagePlatform
  readonly image: MockImageArchive
  readonly inspection: typeof ReplayContainerInspectionSchema.Type
  readonly imageInspection: {
    readonly Id: string
    readonly Descriptor: { readonly digest: string }
    readonly Config: { readonly Env: readonly string[] }
  }
  readonly files: Record<string, Uint8Array>
}

const buildMockImage = (input: {
  readonly repository: string
  readonly sourceRevision: string
  readonly parameters: JevProtocol
  readonly executableContent: string
  readonly platform: ReplayImagePlatform
}): MockImageArchive => {
  const entries = Result.getOrThrow(nativeReplayStrategyManifest(input.parameters))
  const jevRoot = entries.find((entry) => entry.engine === ResearchStrategyEngine.Jev)
  if (jevRoot === undefined) throw new Error('Missing Jev root binding')
  const dependenciesJson = JSON.stringify({
    schemaVersion: 'bayn.jev-compiler-dependencies.v5',
    sourceRevision: input.sourceRevision,
    bunVersion: '1.4.2',
    files: { 'node_modules/observer-fixture/index.js': hash({ fixtureDependency: jevRoot.protocolHash }) },
    controlFiles: {},
    compilerFiles: {},
    applicationStrategyBinding: jevRoot,
    compiledReplayStrategies: entries,
  })
  const tarScript = `
import io, json, sys, tarfile
payload = json.loads(sys.stdin.read())
buf = io.BytesIO()
with tarfile.open(fileobj=buf, mode='w') as archive:
    for name, text in [
        ('backtest-command.js', payload['executable']),
        ('jev-compiler-dependencies.json', payload['dependencies']),
    ]:
        data = text.encode('utf-8')
        store_path = 'nix/store/test-bayn/app/services/bayn/dist/' + name
        info = tarfile.TarInfo(store_path)
        info.size = len(data)
        archive.addfile(info, io.BytesIO(data))
        link = tarfile.TarInfo('app/services/bayn/dist/' + name)
        link.type = tarfile.SYMTYPE
        link.linkname = '/' + store_path
        archive.addfile(link)
sys.stdout.buffer.write(buf.getvalue())
`
  const spawned = Bun.spawnSync(['python3', '-c', tarScript], {
    stdin: new TextEncoder().encode(
      JSON.stringify({ executable: input.executableContent, dependencies: dependenciesJson }),
    ),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (spawned.exitCode !== 0) throw new Error(`Failed building mock OCI tar: ${spawned.stderr.toString()}`)
  const archiveBytes = new Uint8Array(spawned.stdout)
  const [os, architecture] = input.platform.split('/')
  const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
  const configBytes = encode({
    os,
    architecture,
    config: {
      Labels: {
        'org.opencontainers.image.source': 'https://github.com/proompteng/lab',
        'org.opencontainers.image.revision': input.sourceRevision,
        'proompteng.ai/bayn.strategy-behavior-hash': jevRoot.strategy.behaviorHash,
        'proompteng.ai/bayn.strategy-parameter-hash': jevRoot.strategy.parameterHash,
        'proompteng.ai/bayn.strategy-protocol-hash': jevRoot.protocolHash,
      },
    },
  })
  const configDigest = `sha256:${sha256(configBytes)}`
  const layerBytes = new Uint8Array(gzipSync(archiveBytes))
  const manifestBytes = encode({
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config: {
      mediaType: 'application/vnd.oci.image.config.v1+json',
      digest: configDigest,
      size: configBytes.length,
    },
    layers: [
      {
        mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip',
        digest: `sha256:${sha256(layerBytes)}`,
        size: layerBytes.length,
      },
    ],
  })
  const manifestDigest = `sha256:${sha256(manifestBytes)}`
  const indexBytes = encode({
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: [
      {
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        digest: manifestDigest,
        size: manifestBytes.length,
        platform: { os, architecture },
      },
    ],
  })
  const imageDigest = `sha256:${sha256(indexBytes)}`
  return {
    repository: input.repository,
    imageDigest,
    manifestDigest,
    configDigest,
    executableSha256: sha256(input.executableContent),
    indexBytes,
    manifestBytes,
    configBytes,
    archiveBytes,
  }
}

const withLocalUnixSocket = <A, E, R>(fn: (socketPath: string) => Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'bayn-sock-' })
      const socketPath = `${dir}/d.sock`
      yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<ReturnType<typeof createServer>>((resolve, reject) => {
              const server = createServer()
              server.once('error', reject)
              server.listen(socketPath, () => resolve(server))
            }),
        ),
        (server) =>
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                server.close(() => resolve())
              }),
          ),
      )
      return yield* fn(socketPath)
    }),
  )

const createTimedObservedSizingFixture = async (options?: {
  readonly usesEquityExecutionTape?: boolean
  readonly inferenceMode?: 'retained-responses' | 'measured-providers'
}) => {
  const usesTape = options?.usesEquityExecutionTape ?? true
  const inferenceMode = options?.inferenceMode ?? 'retained-responses'
  const original = controlBindingFixture()
  const template = original.plan.controlTemplate.backtest
  const { interval, assumptions, cadence, fractionalTrading, jevInstructionsHash } = template
  const repository = 'registry.example.com/lab/bayn'
  const platform = ReplayImagePlatform.Amd64
  const arrivalsBytes = new Uint8Array(compressedControlFixture(currentJevReplayFixture().body))
  const { universeId, universeSymbolHash, universe: symbols } = currentEquityMarketProfile
  const executionTape = usesTape
    ? equityExecutionTapeFixture(
        interval,
        symbols.map((symbol) => ({
          kind: 'quote' as const,
          symbol,
          at: interval.startAt,
          bid: 100,
          ask: 100.01,
          bidSize: 1000,
          askSize: 1000,
        })),
      )
    : undefined
  const tape =
    executionTape === undefined
      ? undefined
      : await Effect.runPromise(
          readEquityExecutionTape(Stream.make(executionTape.bytes), executionTape.reference, {
            universeId,
            universeSymbolHash,
            symbols,
          }),
        )

  const artifacts = new Map<string, Uint8Array>()
  const retainBytes = (bytes: Uint8Array) => {
    const digest = sha256(bytes)
    artifacts.set(digest, bytes)
    return digest
  }
  const retainText = (text: string) => retainBytes(new TextEncoder().encode(text))

  const sourceReceiptHash = retainText(original.receiptText)
  if (executionTape !== undefined) artifacts.set(executionTape.reference.sha256, executionTape.bytes)
  const supportHash = retainText('Synthetic registered support for all three policies')
  const allocationBasis = retainText('Synthetic weights for a single shared invoice')
  const invoiceSource = retainText('Synthetic invoice for twelve dollars')
  const coverageSource = retainText('Synthetic complete service period and invoice coverage')
  const inferenceRateCard = replayRateCardFixture({
    jev: { inputMicrosPerMillionTokens: '42000', outputMicrosPerMillionTokens: '0' },
    chart: null,
  })

  const candidateParams: JevProtocol = { ...defaultJevProtocolDocument, horizonMinutes: 14, maximumHoldingMinutes: 14 }
  const incumbentParams: JevProtocol = defaultJevProtocolDocument
  const candidateImage = buildMockImage({
    repository,
    sourceRevision: template.build.sourceRevision,
    parameters: candidateParams,
    executableContent: '// synthetic candidate backtest executable\n',
    platform,
  })
  const incumbentImage = buildMockImage({
    repository,
    sourceRevision: template.build.sourceRevision,
    parameters: incumbentParams,
    executableContent: '// synthetic incumbent backtest executable\n',
    platform,
  })

  const makeArm = (parameters: JevProtocol, image: MockImageArchive, scopeTag: string) => {
    const strategyBinding = Result.getOrThrow(
      makeResearchStrategyBinding({ engine: ResearchStrategyEngine.Jev, parameters }),
    )
    return {
      strategyBinding,
      build: {
        ...template.build,
        imageRepository: repository,
        imageDigest: image.imageDigest,
        strategyBehaviorHash: strategyBinding.strategy.behaviorHash,
        strategyParameterHash: strategyBinding.strategy.parameterHash,
      },
      accountBindingHash: hash({ expenseScope: scopeTag }),
      inferenceRateCard,
    }
  }

  const incumbentArm = makeArm(incumbentParams, incumbentImage, 'incumbent')
  const arms = {
    [Candidate]: makeArm(candidateParams, candidateImage, 'candidate'),
    [Incumbent]: incumbentArm,
    [SizeOnly]: { ...incumbentArm, accountBindingHash: hash({ expenseScope: 'timed-size-only' }) },
  }
  const imagesByPolicy: Record<SizingPolicy, MockImageArchive> = {
    [Candidate]: candidateImage,
    [Incumbent]: incumbentImage,
    [SizeOnly]: incumbentImage,
  }

  const physical = { ...original.opening, build: arms[Incumbent].build }
  const openingFileHash = retainText(JSON.stringify(physical))
  const rawCalendar = Schema.decodeUnknownSync(BacktestInputV13Schema.fields.calendar)(template.calendar)
  const calendar = Result.getOrThrow(
    normalizeMarketCalendarResult(rawCalendar.slice(0, 2), { start: '2026-09-04', end: '2026-09-08' }),
  )
  const { sessions } = Result.getOrThrow(qualificationCalendar(calendar))
  const asOf = '2026-09-09T00:01:00.000Z'
  const sizeOnlyEntrySizingControl = Schema.decodeUnknownSync(
    ReplayEntrySizingControlSchema,
    strictParseOptions,
  )({
    schemaVersion: replayEntrySizingControlSchemaVersion,
    timeZone: 'America/New_York',
    sessions: sessions.map(({ sessionDate }) => ({
      sessionDate,
      effectiveFromLocalTime: '12:00:00.000',
      scalePpm: 845_829,
    })),
  })

  const weights = policies
    .flatMap((policy, i) =>
      sessions.map(({ sessionDate }) => ({
        accountBindingHash: arms[policy].accountBindingHash,
        sessionDate,
        weight: String(i + 1),
      })),
    )
    .sort(
      (a, b) => a.accountBindingHash.localeCompare(b.accountBindingHash) || a.sessionDate.localeCompare(b.sessionDate),
    )
  const expenseScope = {
    provider: 'synthetic-replay',
    category: OperatingCostCategory.Data,
    serviceStartDate: '2026-09-04',
    serviceEndDateExclusive: '2026-09-09',
  }
  const consumption = {
    ...expenseScope,
    documentId: hash('synthetic document'),
    lineId: 'shared-data',
    sourceHash: invoiceSource,
    grossAmountMicros: '12000000',
    unallocatedMicros: '0',
    credits: [],
    allocations: weights.map(({ weight, ...scope }) => ({
      ...scope,
      amountMicros: (BigInt(weight) * 1_000_000n).toString(),
      sourceHash: invoiceSource,
    })),
  }
  const retainedOpeningRisk = {
    accountId: physical.broker.accountId,
    policyHash: hash(physical.inputs.policy),
    evidenceSha256: openingFileHash,
    observedAt: physical.inputs.observedAt,
    dayStartEquityMicros: physical.inputs.dayStartEquityMicros,
    peakEquityMicros: physical.inputs.peakEquityMicros,
    dailyTradedNotionalMicros: physical.dailyTradedNotionalMicros,
  }

  const containers = {} as Record<SizingPolicy, MockContainerRecord>
  const evidence = {} as Record<
    SizingPolicy,
    {
      readonly reportFileHash: string
      readonly costs: {
        readonly allocationRuleHash: string
        readonly asOf: string
        readonly inferenceCalls: readonly []
        readonly inferenceTariff: typeof inferenceRateCard
        readonly sessions: readonly unknown[]
      }
    }
  >

  for (const policy of policies) {
    const selected = arms[policy]
    if (selected.strategyBinding.engine !== ResearchStrategyEngine.Jev) throw new Error('Expected Jev arm')
    const replayRole = policy === Candidate ? Candidate : Incumbent
    const recording = {
      schemaVersion: 'bayn.replay-inference-recording.v1' as const,
      sourceManifestHash: hash(original.source),
      sourceRevision: selected.build.sourceRevision,
      strategyBehaviorHash: selected.build.strategyBehaviorHash,
      strategyParameterHash: selected.build.strategyParameterHash,
      jevInstructionsHash,
      calls: [],
    }
    const inference =
      inferenceMode === 'retained-responses'
        ? {
            ...template.inference,
            mode: 'retained-responses' as const,
            costs: inferenceRateCard,
            recordingHash: hash(recording),
            recording,
          }
        : {
            ...template.inference,
            mode: 'measured-providers' as const,
            costs: inferenceRateCard,
          }
    const backtest = Schema.decodeUnknownSync(
      BacktestInputV13Schema,
      strictParseOptions,
    )({
      ...template,
      source: original.source,
      ...(executionTape === undefined ? {} : { equityExecutionTape: executionTape.reference }),
      schemaVersion: 'bayn.backtest.v13',
      alphaBaselinePreparations: [],
      regularSessionReporting: true,
      policy: replayRole,
      ...(policy === SizeOnly ? { entrySizingControl: sizeOnlyEntrySizingControl } : {}),
      build: selected.build,
      strategyBinding: selected.strategyBinding,
      inference,
      openingCashMicros: retainedOpeningRisk.dayStartEquityMicros,
      retainedOpeningRisk,
    })
    const prepared = Result.getOrThrow(
      reproduceRegisteredJevBacktest(backtest, original.receipt, selected.strategyBinding.parameters),
    )
    if (prepared.openingRisk === undefined) throw new Error('Expected retained opening risk')
    const { runId } = prepared
    const mandate = Result.getOrThrow(
      makeReplayResearchMandate({
        runId,
        activation: backtest.build,
        strategy: {
          ...prepared.policyIdentity.strategy,
          protocolHash: selected.strategyBinding.protocolHash,
        },
        broker: {
          accountId: prepared.identity.accountId,
          identityHash: prepared.identity.identityHash,
        },
        riskPolicyHash: prepared.openingRisk.riskPolicyHash,
      }),
    )
    const authorityGeneration = Result.getOrThrow(
      makeResearchCapitalGrantGenerationResult({
        ...mandate.proof,
        schemaVersion: legacyAuthorityGenerationV3SchemaVersion,
        maximum: Authority.Execution,
        previousGenerationHash: mandate.sourceGenerationHash,
        reconciliationId: hash({ replayActivationReconciliation: runId }),
        reconciliationContentHash: hash({ replayActivationContent: runId }),
      }),
    )
    const brokerConfig = {
      ...Result.getOrThrow(backtestBrokerEvidenceConfig(prepared)),
      ...(tape === undefined ? {} : { equityExecutionTape: tape }),
    }
    const brokerCheckpoint = Result.getOrThrow(
      makeReplayBrokerCheckpoint(
        brokerConfig,
        {
          schemaVersion: 'bayn.simulated-broker-state.v7',
          createdAt: interval.startAt,
          runId,
          accountId: `replay-${runId}`,
          ledger: Result.getOrThrow(createReplayLedger(backtest.openingCashMicros)),
          orders: [],
          fills: [],
          fees: [],
          sessionCloses: prepared.reportingWindows.map(({ date }) => ({
            sessionDate: date,
            equityMicros: backtest.openingCashMicros,
            valuationQualified: true,
          })),
        },
        interval.endAt,
      ),
    )
    const passLogBytes = new Uint8Array(gzipSync(`{"policy":"${policy}","runId":"${runId}"}\n`))
    const image = imagesByPolicy[policy]
    const comparisonInput = backtestComparisonInput(prepared.input)
    const reportBody = {
      schemaVersion: 'bayn.backtest-report.v11',
      evidenceMode: 'simulated-production-execution',
      completion: 'COMPLETE',
      issues: [],
      comparisonInput,
      comparisonInputHash: hash(comparisonInput),
      sourceReceiptHash,
      replayReplicate: backtest.replicate,
      runId,
      build: {
        ...backtest.build,
        declaredImageDigest: backtest.build.imageDigest,
        imageDigestVerification: 'unverified-input',
        executableStrategy: selected.strategyBinding.strategy,
        sourceAndStrategyVerification: 'embedded' as const,
      },
      brokerState: brokerCheckpoint.state,
      brokerCheckpoint,
      jevInstructions: { document: jevInstructions, contentHash: jevInstructionsHash },
      batches: [],
      authorityGenerations: [authorityGeneration],
      decisions: [],
      closingDecisions: [],
      protectionIntents: [],
      mutations: [],
      decisionAdmissions: [],
      executableSha256: image.executableSha256,
      passLog: {
        file: 'passes.ndjson.gz' as const,
        encoding: 'gzip-members-json-lines-order-execution-deltas-v1' as const,
        sha256: sha256(passLogBytes),
        records: 1,
      },
      inference: {
        definition: prepared.input.inference,
        calls: [],
        providerDispatchCount: 0,
        retainedCallCount: 0,
      },
      sessions: prepared.reportingWindows.map(({ date }) => ({
        sessionDate: date,
        completion: 'COMPLETE',
        issues: [],
      })),
    }
    const reportBytes = new TextEncoder().encode(JSON.stringify({ ...reportBody, reportHash: hash(reportBody) }))
    const reportFileHash = retainBytes(reportBytes)
    evidence[policy] = {
      reportFileHash,
      costs: {
        allocationRuleHash: hash(costAttributionRule),
        asOf,
        inferenceCalls: [],
        inferenceTariff: inferenceRateCard,
        sessions: sessions.map(({ sessionDate }) => ({
          schemaVersion: 'bayn.operating-cost-evidence.v1',
          accountBindingHash: selected.accountBindingHash,
          sessionDate,
          asOf,
          currency: 'USD',
          trading: null,
          coverage: Object.values(OperatingCostCategory).map((category) => ({
            category,
            status: OperatingCostCoverage.Complete,
            sourceHash: coverageSource as string | null,
          })),
          consumption: [consumption],
          prepaidFunding: [],
        })),
      },
    }

    const containerId = hash({ container: policy, runId })
    const baseEnv = ['PATH=/usr/local/bin:/usr/bin:/bin', 'NODE_ENV=production']
    const inspection = Schema.decodeUnknownSync(ReplayContainerInspectionSchema)({
      Id: containerId,
      Image: image.manifestDigest,
      ImageManifestDescriptor: { digest: image.manifestDigest },
      Created: '2026-09-08T20:01:00.000000000Z',
      RestartCount: 0,
      State: {
        Status: 'exited',
        Running: false,
        Paused: false,
        Restarting: false,
        Dead: false,
        OOMKilled: false,
        ExitCode: 0,
        Error: '',
        StartedAt: '2026-09-08T20:02:00.000000001Z',
        FinishedAt: '2026-09-08T20:03:00.000000002Z',
      },
      Config: {
        Image: `${repository}@${image.imageDigest}`,
        Entrypoint: ['node'],
        Cmd: [
          '/app/services/bayn/dist/backtest-command.js',
          '--input',
          '/evidence/input.json',
          '--arrivals',
          '/evidence/arrivals.ndjson.gz',
          '--source-receipt',
          '/evidence/source-receipt.json',
          '--source-receipt-sha256',
          sourceReceiptHash,
          '--output',
          '/result/run',
          ...(executionTape === undefined
            ? []
            : ['--equity-execution-tape', '/evidence/equity-execution-tape.ndjson.gz']),
        ],
        Env: [
          ...baseEnv,
          'TMPDIR=/result',
          'BAYN_BACKTEST_POSTGRES_URL=postgresql://test:test@127.0.0.1/bayn_replay',
          'BAYN_BACKTEST_TIGERBEETLE_ADDRESS=127.0.0.1:3000',
          'BAYN_BACKTEST_TIGERBEETLE_CLUSTER_ID=42',
          'BAYN_BACKTEST_TIGERBEETLE_LEDGER=42',
        ],
      },
      HostConfig: {
        ReadonlyRootfs: true,
        Privileged: false,
        CapDrop: ['ALL'],
        CapAdd: null,
        SecurityOpt: ['no-new-privileges=true'],
        RestartPolicy: { Name: 'no' },
      },
      Mounts: [
        { Type: 'bind', Destination: '/evidence', RW: false },
        { Type: 'bind', Destination: '/result', RW: true },
      ],
    })

    containers[policy] = {
      policy,
      containerId,
      platform,
      image,
      inspection,
      imageInspection: {
        Id: image.manifestDigest,
        Descriptor: { digest: image.manifestDigest },
        Config: { Env: baseEnv },
      },
      files: {
        '/evidence/input.json': new TextEncoder().encode(JSON.stringify(backtest)),
        '/evidence/source-receipt.json': new TextEncoder().encode(original.receiptText),
        '/evidence/arrivals.ndjson.gz': arrivalsBytes,
        ...(executionTape === undefined ? {} : { '/evidence/equity-execution-tape.ndjson.gz': executionTape.bytes }),
        '/result/run/report.json': reportBytes,
        '/result/run/passes.ndjson.gz': passLogBytes,
      },
    }
  }

  const registration = {
    schemaVersion: 'bayn.jev-sizing-research-registration.v1' as const,
    registeredAt: '2026-09-03T20:00:00.000Z',
    attemptIndex: 1,
    calendar,
    scenario: {
      marketSources: original.source.marketSources,
      usesEquityExecutionTape: usesTape,
      assumptions,
      cadence,
      fractionalTrading,
      inferenceMode,
      maximumCalls: template.inference.maximumCalls,
      jevInstructionsHash,
    },
    sizeOnlyEntrySizingControl,
    opening: { ...original.plan.candidate, build: physical.build },
    policies: arms,
    costAllocationPlans: [{ ...expenseScope, basisSourceHash: allocationBasis, weights }],
    statisticalPlan: {
      method: 'CONDITIONAL_HOEFFDING_V1' as const,
      meanModel: 'DETERMINISTIC_CONDITIONAL_SESSION_MEANS' as const,
      supports: policies.map((policy) => ({
        policy,
        lowerMicros: '-5000000',
        upperMicros: '5000000',
        sourceHash: supportHash,
        assumption: 'Synthetic test support, fixed before observation.',
      })),
    },
  }

  const payload = {
    schemaVersion: 'bayn.jev-sizing-research-evidence.v1' as const,
    registration,
    asOf,
    sourceReceiptHash,
    openingFileHash,
    evidence,
  }

  const observationInput = {
    schemaVersion: 'bayn.sizing-replay-observation.v1' as const,
    containers: {
      [Candidate]: { containerId: containers[Candidate].containerId, imagePlatform: platform },
      [Incumbent]: { containerId: containers[Incumbent].containerId, imagePlatform: platform },
      [SizeOnly]: { containerId: containers[SizeOnly].containerId, imagePlatform: platform },
    },
  }

  const targetFor = (policy: SizingPolicy): SizingReplayObservationTarget => {
    const base = {
      registrationHash: hash(registration),
      sourceReceiptHash,
      usesEquityExecutionTape: usesTape,
      strategyBinding: arms[policy].strategyBinding,
      build: arms[policy].build,
    }
    return policy === SizeOnly
      ? { ...base, policy, entrySizingControl: sizeOnlyEntrySizingControl }
      : { ...base, policy }
  }

  return {
    payload,
    registration,
    registrationHash: hash(registration),
    artifacts,
    containers,
    observationInput,
    sizeOnlyEntrySizingControl,
    targetFor,
  }
}

interface MockObserverOptions {
  readonly socketPath: string
  readonly daemonIdByContainer?: ReadonlyMap<string, string>
  readonly mutateInspectAfterFirst?: (
    containerId: string,
    original: typeof ReplayContainerInspectionSchema.Type,
  ) => typeof ReplayContainerInspectionSchema.Type
  readonly dockerCalls?: string[][]
  readonly stallOnContainerId?: string
  readonly stalledDeferred?: Deferred.Deferred<void>
}

const makeMockObserverSpawner = (
  records: Readonly<Record<SizingPolicy, MockContainerRecord>>,
  options: MockObserverOptions,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const byContainerId = new Map(Object.values(records).map((record) => [record.containerId, record]))
    const imagesByDigest = new Map<string, MockImageArchive>()
    for (const record of Object.values(records)) {
      imagesByDigest.set(`${record.image.repository}@${record.image.imageDigest}`, record.image)
      imagesByDigest.set(`${record.image.repository}@${record.image.manifestDigest}`, record.image)
      imagesByDigest.set(`${record.image.repository}@${record.image.configDigest}`, record.image)
    }
    const inspectCounts = new Map<string, number>()
    let activeContainerId: string | undefined
    let pidCounter = 500

    const completedHandle = (stdoutBytes: Uint8Array, exitCode = 0, stderrText = '') =>
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(++pidCounter),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: stdoutBytes.length === 0 ? Stream.empty : Stream.make(stdoutBytes),
        stderr: stderrText === '' ? Stream.empty : Stream.make(new TextEncoder().encode(stderrText)),
        all: stdoutBytes.length === 0 ? Stream.empty : Stream.make(stdoutBytes),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      })

    return ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (command._tag !== 'StandardCommand') return yield* Effect.die('Expected StandardCommand')
        const rawArgs = command.args.map((arg) => (typeof arg === 'string' ? arg : Redacted.value(arg)))
        if (command.command === 'python3') return yield* realSpawner.spawn(command)
        if (command.command === 'docker') {
          options.dockerCalls?.push([...rawArgs])
          if (
            rawArgs[0] !== '--host' ||
            rawArgs[1] !== `unix://${options.socketPath}` ||
            command.options.extendEnv !== true ||
            command.options.env?.['DOCKER_HOST'] !== `unix://${options.socketPath}` ||
            command.options.env?.['DOCKER_CONTEXT'] !== undefined ||
            command.options.env?.['DOCKER_TLS_VERIFY'] !== undefined ||
            command.options.env?.['DOCKER_CERT_PATH'] !== undefined
          )
            return yield* Effect.die('Docker command did not pin the exact trusted local Unix socket and clean env')
          const args = rawArgs.slice(2)
          if (args[0] === 'container' && args[1] === 'inspect') {
            const containerId = args[2] ?? ''
            activeContainerId = containerId
            if (options.stallOnContainerId === containerId && options.stalledDeferred !== undefined) {
              yield* Deferred.succeed(options.stalledDeferred, undefined)
              let running = true
              return yield* Effect.acquireRelease(
                Effect.succeed(
                  ChildProcessSpawner.makeHandle({
                    pid: ChildProcessSpawner.ProcessId(++pidCounter),
                    exitCode: Effect.never,
                    isRunning: Effect.sync(() => running),
                    kill: () =>
                      Effect.sync(() => {
                        running = false
                      }),
                    stdin: Sink.drain,
                    stdout: Stream.empty,
                    stderr: Stream.empty,
                    all: Stream.empty,
                    getInputFd: () => Sink.drain,
                    getOutputFd: () => Stream.empty,
                    unref: Effect.succeed(Effect.void),
                  }),
                ),
                (handle) => handle.kill().pipe(Effect.ignore),
              )
            }
            const record = byContainerId.get(containerId)
            if (record === undefined) return completedHandle(new Uint8Array(), 1, `No such container: ${containerId}`)
            const seen = inspectCounts.get(containerId) ?? 0
            inspectCounts.set(containerId, seen + 1)
            const inspection =
              seen > 0 && options.mutateInspectAfterFirst !== undefined
                ? options.mutateInspectAfterFirst(containerId, record.inspection)
                : record.inspection
            return completedHandle(new TextEncoder().encode(JSON.stringify([inspection])))
          }
          if (args[0] === 'cp') {
            const source = args[1] ?? ''
            const destination = args[2] ?? ''
            const colon = source.indexOf(':')
            const containerId = source.slice(0, colon)
            const containerPath = source.slice(colon + 1)
            const record = byContainerId.get(containerId)
            const bytes = record?.files[containerPath]
            if (bytes === undefined) return completedHandle(new Uint8Array(), 1, `Missing file ${source}`)
            yield* fs.writeFile(destination, bytes)
            return completedHandle(new Uint8Array())
          }
          if (args[0] === 'image' && args[1] === 'inspect') {
            const imageId = args[4] ?? ''
            const match = Object.values(records).find((record) => record.imageInspection.Id === imageId)
            if (match === undefined) return completedHandle(new Uint8Array(), 1, `No such image: ${imageId}`)
            return completedHandle(new TextEncoder().encode(JSON.stringify([match.imageInspection])))
          }
          if (args[0] === 'info') {
            const daemonId =
              (activeContainerId === undefined ? undefined : options.daemonIdByContainer?.get(activeContainerId)) ??
              'trusted-local-docker-daemon-01'
            return completedHandle(new TextEncoder().encode(JSON.stringify({ ID: daemonId })))
          }
          return completedHandle(new Uint8Array(), 1, `Unsupported docker args: ${args.join(' ')}`)
        }
        if (command.command === 'crane') {
          const [sub, ref, dest] = rawArgs
          const image = ref === undefined ? undefined : imagesByDigest.get(ref)
          if (image === undefined) return completedHandle(new Uint8Array(), 1, `Unknown ref: ${ref}`)
          if (sub === 'manifest') {
            const digest = ref?.split('@')[1]
            const bytes = digest === image.imageDigest ? image.indexBytes : image.manifestBytes
            return completedHandle(Buffer.concat([bytes, Buffer.from('\n')]))
          }
          if (sub === 'blob') return completedHandle(image.configBytes)
          if (sub === 'export' && dest !== undefined) {
            yield* fs.writeFile(dest, image.archiveBytes)
            return completedHandle(new Uint8Array())
          }
          return completedHandle(new Uint8Array(), 1, `Unsupported crane args: ${rawArgs.join(' ')}`)
        }
        return yield* Effect.die(`Unexpected command ${command.command}`)
      }),
    )
  })

test('assessObservedSizingResearch binds the native timed registration through the assessor callback at the trusted local socket', async () => {
  const f = await createTimedObservedSizingFixture({ usesEquityExecutionTape: true })
  const dockerCalls: string[][] = []

  await Effect.runPromise(
    withLocalUnixSocket((socketPath) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'bayn-sizing-obs-' })
        for (const [digest, bytes] of f.artifacts) yield* fs.writeFile(`${dir}/${digest}`, bytes)
        const packetText = JSON.stringify({
          payload: f.payload,
          artifacts: [...f.artifacts.keys()].map((digest) => ({ sha256: digest, path: digest })),
        })
        const packetPath = `${dir}/packet.json`
        yield* fs.writeFileString(packetPath, packetText)
        const observationText = JSON.stringify(f.observationInput)
        const observationPath = `${dir}/observation.json`
        yield* fs.writeFileString(observationPath, observationText)

        const spawner = yield* makeMockObserverSpawner(f.containers, { socketPath, dockerCalls })
        const result = yield* assessObservedSizingResearch({
          packetPath,
          packetHash: sha256(packetText),
          registrationHash: f.registrationHash,
          observationPath,
          observationHash: sha256(observationText),
          dockerSocket: socketPath,
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
        )

        expect(result.scope).toBe('RESEARCH_ONLY')
        expect(result.qualification).toBe('NOT_ASSESSED')
        expect(result.registrationHash).toBe(f.registrationHash)
        expect(result.policies).toHaveLength(3)
        expect(result.policies.every((row) => row.complete)).toBe(true)
        expect(
          result.policies.every((row) => row.executionAttestation.status === 'TRUSTED_CONTAINER_DAEMON_OBSERVATION'),
        ).toBe(true)
        expect(new Set(result.policies.map((row) => row.executionAttestation.receiptHash)).size).toBe(3)
        expect(dockerCalls.length).toBeGreaterThan(0)
        expect(dockerCalls.every((args) => args[0] === '--host' && args[1] === `unix://${socketPath}`)).toBe(true)
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )
}, 25000)

test('timed observer denies missing or mutated timing control, role mismatch, unexpected control, excess input fields and measured-providers', async () => {
  const f = await createTimedObservedSizingFixture({ usesEquityExecutionTape: true })
  const measured = await createTimedObservedSizingFixture({
    usesEquityExecutionTape: true,
    inferenceMode: 'measured-providers',
  })

  await Effect.runPromise(
    withLocalUnixSocket((socketPath) =>
      Effect.gen(function* () {
        const runObserved = (
          fixtureData: typeof f,
          records: Readonly<Record<SizingPolicy, MockContainerRecord>>,
          daemonIdByContainer?: ReadonlyMap<string, string>,
        ) =>
          Effect.gen(function* () {
            const spawner = yield* makeMockObserverSpawner(records, {
              socketPath,
              ...(daemonIdByContainer === undefined ? {} : { daemonIdByContainer }),
            })
            return yield* assessSizingResearch(
              fixtureData.payload,
              fixtureData.registrationHash,
              fixtureData.artifacts,
              (target) => {
                const container = fixtureData.observationInput.containers[target.policy]
                return observeSizingReplayExecution(
                  {
                    registrationHash: target.registrationHash,
                    sourceCutHash: target.sourceReceiptHash,
                    containerId: container.containerId,
                    imagePlatform: container.imagePlatform,
                  },
                  target,
                  { dockerSocket: socketPath },
                )
              },
            ).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
              Effect.result,
            )
          })

        const rawSizeOnlyInput = JSON.parse(
          new TextDecoder().decode(f.containers[SizeOnly].files['/evidence/input.json']),
        ) as Record<string, unknown>
        const { entrySizingControl: _removed, ...withoutControl } = rawSizeOnlyInput

        // 1. SIZE_ONLY_JEV missing entrySizingControl fails closed.
        expect(
          yield* runObserved(f, {
            ...f.containers,
            [SizeOnly]: {
              ...f.containers[SizeOnly],
              files: {
                ...f.containers[SizeOnly].files,
                '/evidence/input.json': new TextEncoder().encode(JSON.stringify(withoutControl)),
              },
            },
          }),
        ).toMatchObject({
          _tag: 'Failure',
          failure: { message: expect.stringContaining('changed its registered timing control') },
        })

        // 2. SIZE_ONLY_JEV mutating scalePpm fails closed.
        expect(
          yield* runObserved(f, {
            ...f.containers,
            [SizeOnly]: {
              ...f.containers[SizeOnly],
              files: {
                ...f.containers[SizeOnly].files,
                '/evidence/input.json': new TextEncoder().encode(
                  JSON.stringify({
                    ...rawSizeOnlyInput,
                    entrySizingControl: {
                      ...f.sizeOnlyEntrySizingControl,
                      sessions: f.sizeOnlyEntrySizingControl.sessions.map((s) => ({ ...s, scalePpm: 845_828 })),
                    },
                  }),
                ),
              },
            },
          }),
        ).toMatchObject({
          _tag: 'Failure',
          failure: { message: expect.stringContaining('changed its registered timing control') },
        })

        // 3. SIZE_ONLY_JEV executing under JEV (Candidate) role instead of INCUMBENT_JEV fails closed.
        expect(
          Result.isFailure(
            yield* runObserved(f, {
              ...f.containers,
              [SizeOnly]: {
                ...f.containers[SizeOnly],
                files: {
                  ...f.containers[SizeOnly].files,
                  '/evidence/input.json': new TextEncoder().encode(
                    JSON.stringify({ ...rawSizeOnlyInput, policy: Candidate }),
                  ),
                },
              },
            }),
          ),
        ).toBe(true)

        // 4. INCUMBENT_JEV smuggling entrySizingControl fails closed.
        const rawIncumbentInput = JSON.parse(
          new TextDecoder().decode(f.containers[Incumbent].files['/evidence/input.json']),
        ) as Record<string, unknown>
        expect(
          yield* runObserved(f, {
            ...f.containers,
            [Incumbent]: {
              ...f.containers[Incumbent],
              files: {
                ...f.containers[Incumbent].files,
                '/evidence/input.json': new TextEncoder().encode(
                  JSON.stringify({ ...rawIncumbentInput, entrySizingControl: f.sizeOnlyEntrySizingControl }),
                ),
              },
            },
          }),
        ).toMatchObject({
          _tag: 'Failure',
          failure: { message: expect.stringContaining('changed its registered timing control') },
        })

        // 5. Unknown excess property in container /evidence/input.json fails strict v13 decoding.
        expect(
          Result.isFailure(
            yield* runObserved(f, {
              ...f.containers,
              [Candidate]: {
                ...f.containers[Candidate],
                files: {
                  ...f.containers[Candidate].files,
                  '/evidence/input.json': new TextEncoder().encode(
                    JSON.stringify({
                      ...(JSON.parse(
                        new TextDecoder().decode(f.containers[Candidate].files['/evidence/input.json']),
                      ) as Record<string, unknown>),
                      unverifiedOverride: true,
                    }),
                  ),
                },
              },
            }),
          ),
        ).toBe(true)

        // 6. Measured-providers registration cannot pass container-daemon observation.
        expect(Result.isFailure(yield* runObserved(measured, measured.containers))).toBe(true)

        // 7. Split daemon identity across arms fails closed in assessSizingResearch.
        expect(
          yield* runObserved(
            f,
            f.containers,
            new Map([
              [f.containers[Candidate].containerId, 'daemon-a'],
              [f.containers[Incumbent].containerId, 'daemon-b'],
              [f.containers[SizeOnly].containerId, 'daemon-a'],
            ]),
          ),
        ).toMatchObject({
          _tag: 'Failure',
          failure: { message: expect.stringContaining('distinct containers from one trusted daemon') },
        })
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )
}, 25000)

test('denial matrix rejects remote sockets, env hijacks, embedded receipts, tampered artifacts and lifecycle failures', async () => {
  const f = await createTimedObservedSizingFixture({ usesEquityExecutionTape: true })

  await Effect.runPromise(
    withLocalUnixSocket((socketPath) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'bayn-sizing-denials-' })
        const regularFile = `${dir}/not-a-socket`
        yield* fs.writeFileString(regularFile, 'plain file')

        const candidateTarget = f.targetFor(Candidate)
        const candidateRequest = {
          registrationHash: f.registrationHash,
          sourceCutHash: f.payload.sourceReceiptHash,
          containerId: f.containers[Candidate].containerId,
          imagePlatform: ReplayImagePlatform.Amd64,
        }
        const spawner = yield* makeMockObserverSpawner(f.containers, { socketPath })

        // 1. Conflicting DOCKER_HOST / DOCKER_CONTEXT / TLS env vars fail closed before docker is spawned.
        for (const env of [
          { DOCKER_HOST: 'tcp://127.0.0.1:2375' },
          { DOCKER_HOST: 'unix:///var/run/other.sock' },
          { DOCKER_CONTEXT: 'remote-context' },
          { DOCKER_TLS_VERIFY: '1' },
          { DOCKER_CERT_PATH: '/tmp/certs' },
        ]) {
          expect(
            Result.isFailure(
              yield* observeSizingReplayExecution(candidateRequest, candidateTarget, { dockerSocket: socketPath }).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
                Effect.result,
              ),
            ),
          ).toBe(true)
        }

        // 2. Non-socket file and missing socket path fail closed.
        for (const badSocket of [regularFile, `${dir}/missing.sock`]) {
          expect(
            Result.isFailure(
              yield* observeSizingReplayExecution(candidateRequest, candidateTarget, { dockerSocket: badSocket }).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
                Effect.result,
              ),
            ),
          ).toBe(true)
        }

        // 3. Observation input rejecting caller-supplied receipts, wrong digest, and duplicate container IDs.
        const forgedObsText = JSON.stringify({ ...f.observationInput, receipts: {} })
        const forgedObsPath = `${dir}/forged-obs.json`
        yield* fs.writeFileString(forgedObsPath, forgedObsText)
        expect(
          Result.isFailure(
            yield* readSizingReplayObservationInput(forgedObsPath, sha256(forgedObsText)).pipe(Effect.result),
          ),
        ).toBe(true)

        const dupObsText = JSON.stringify({
          ...f.observationInput,
          containers: {
            ...f.observationInput.containers,
            [SizeOnly]: f.observationInput.containers[Incumbent],
          },
        })
        const dupObsPath = `${dir}/dup-obs.json`
        yield* fs.writeFileString(dupObsPath, dupObsText)
        expect(
          yield* readSizingReplayObservationInput(dupObsPath, sha256(dupObsText)).pipe(Effect.result),
        ).toMatchObject({
          _tag: 'Failure',
          failure: { message: expect.stringContaining('distinct stopped containers') },
        })

        // 4. Non-embedded report (sourceAndStrategyVerification: 'configured') fails closed in observer.
        const candidateReport = JSON.parse(
          new TextDecoder().decode(f.containers[Candidate].files['/result/run/report.json']),
        ) as Record<string, unknown>
        const { reportHash: _rh, ...candidateReportBody } = candidateReport
        const configuredBody = {
          ...candidateReportBody,
          build: {
            ...(candidateReportBody['build'] as Record<string, unknown>),
            sourceAndStrategyVerification: 'configured',
          },
        }
        const configuredSpawner = yield* makeMockObserverSpawner(
          {
            ...f.containers,
            [Candidate]: {
              ...f.containers[Candidate],
              files: {
                ...f.containers[Candidate].files,
                '/result/run/report.json': new TextEncoder().encode(
                  JSON.stringify({ ...configuredBody, reportHash: hash(configuredBody) }),
                ),
              },
            },
          },
          { socketPath },
        )
        expect(
          yield* observeSizingReplayExecution(candidateRequest, candidateTarget, { dockerSocket: socketPath }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, configuredSpawner),
            Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
            Effect.result,
          ),
        ).toMatchObject({
          _tag: 'Failure',
          failure: { message: expect.stringContaining('embedded production build') },
        })

        // 5. Substituted non-Jev strategyBinding, wrong executableSha256, tampered pass log, missing tape flag, and mid-capture container mutation fail closed.
        const rawCandidateInput = JSON.parse(
          new TextDecoder().decode(f.containers[Candidate].files['/evidence/input.json']),
        ) as Record<string, unknown>
        const alphaBinding = Result.getOrThrow(nativeReplayStrategyManifest(defaultJevProtocolDocument)).find(
          (entry) => entry.engine === ResearchStrategyEngine.IntradayAlpha,
        )
        const alphaSpawner = yield* makeMockObserverSpawner(
          {
            ...f.containers,
            [Candidate]: {
              ...f.containers[Candidate],
              files: {
                ...f.containers[Candidate].files,
                '/evidence/input.json': new TextEncoder().encode(
                  JSON.stringify({ ...rawCandidateInput, strategyBinding: alphaBinding }),
                ),
              },
            },
          },
          { socketPath },
        )
        expect(
          Result.isFailure(
            yield* observeSizingReplayExecution(candidateRequest, candidateTarget, { dockerSocket: socketPath }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, alphaSpawner),
              Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
              Effect.result,
            ),
          ),
        ).toBe(true)

        const wrongExeBody = { ...candidateReportBody, executableSha256: hash('forged-executable') }
        const wrongExeSpawner = yield* makeMockObserverSpawner(
          {
            ...f.containers,
            [Candidate]: {
              ...f.containers[Candidate],
              files: {
                ...f.containers[Candidate].files,
                '/result/run/report.json': new TextEncoder().encode(
                  JSON.stringify({ ...wrongExeBody, reportHash: hash(wrongExeBody) }),
                ),
              },
            },
          },
          { socketPath },
        )
        expect(
          Result.isFailure(
            yield* observeSizingReplayExecution(candidateRequest, candidateTarget, { dockerSocket: socketPath }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, wrongExeSpawner),
              Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
              Effect.result,
            ),
          ),
        ).toBe(true)

        const tamperedPassSpawner = yield* makeMockObserverSpawner(
          {
            ...f.containers,
            [Candidate]: {
              ...f.containers[Candidate],
              files: {
                ...f.containers[Candidate].files,
                '/result/run/passes.ndjson.gz': new Uint8Array(gzipSync('tampered-pass-log\n')),
              },
            },
          },
          { socketPath },
        )
        expect(
          Result.isFailure(
            yield* observeSizingReplayExecution(candidateRequest, candidateTarget, { dockerSocket: socketPath }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, tamperedPassSpawner),
              Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
              Effect.result,
            ),
          ),
        ).toBe(true)

        const noTapeFlagSpawner = yield* makeMockObserverSpawner(
          {
            ...f.containers,
            [Candidate]: {
              ...f.containers[Candidate],
              inspection: {
                ...f.containers[Candidate].inspection,
                Config: {
                  ...f.containers[Candidate].inspection.Config,
                  Cmd: (f.containers[Candidate].inspection.Config.Cmd ?? []).slice(0, -2),
                },
              },
            },
          },
          { socketPath },
        )
        expect(
          Result.isFailure(
            yield* observeSizingReplayExecution(candidateRequest, candidateTarget, { dockerSocket: socketPath }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noTapeFlagSpawner),
              Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
              Effect.result,
            ),
          ),
        ).toBe(true)

        const mutatedStateSpawner = yield* makeMockObserverSpawner(f.containers, {
          socketPath,
          mutateInspectAfterFirst: (_id, original) => ({ ...original, RestartCount: 1 }),
        })
        expect(
          Result.isFailure(
            yield* observeSizingReplayExecution(candidateRequest, candidateTarget, { dockerSocket: socketPath }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, mutatedStateSpawner),
              Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
              Effect.result,
            ),
          ),
        ).toBe(true)

        // 6. Malformed container JSON does not leak private field values.
        const secretSpawner = yield* makeMockObserverSpawner(
          {
            ...f.containers,
            [Candidate]: {
              ...f.containers[Candidate],
              files: {
                ...f.containers[Candidate].files,
                '/evidence/input.json': new TextEncoder().encode(
                  '{"private":"sizing-observer-secret-token","policy":123}',
                ),
              },
            },
          },
          { socketPath },
        )
        const secretExit = yield* observeSizingReplayExecution(candidateRequest, candidateTarget, {
          dockerSocket: socketPath,
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, secretSpawner),
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
          Effect.exit,
        )
        expect(Exit.isFailure(secretExit)).toBe(true)
        expect(JSON.stringify(secretExit)).not.toContain('sizing-observer-secret-token')

        // 7. Defect propagation, interruption cleanup, and timeout cancellation with TestClock.
        const captureDirs: string[] = []
        const trackingFs = {
          ...fs,
          makeTempDirectoryScoped: (opts?: Parameters<typeof fs.makeTempDirectoryScoped>[0]) =>
            fs.makeTempDirectoryScoped(opts).pipe(
              Effect.tap((path) =>
                Effect.sync(() => {
                  captureDirs.push(path)
                }),
              ),
            ),
        }
        const defectExit = yield* observeSizingReplayExecution(candidateRequest, candidateTarget, {
          dockerSocket: socketPath,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...trackingFs,
            readFile: () => Effect.die('synthetic observer read defect'),
          }),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
          Effect.exit,
        )
        expect(Exit.isFailure(defectExit) && Cause.hasDies(defectExit.cause)).toBe(true)

        const stalled = yield* Deferred.make<void>()
        const stalledSpawner = yield* makeMockObserverSpawner(f.containers, {
          socketPath,
          stallOnContainerId: f.containers[Candidate].containerId,
          stalledDeferred: stalled,
        })
        const interrupted = yield* observeSizingReplayExecution(candidateRequest, candidateTarget, {
          dockerSocket: socketPath,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, trackingFs),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, stalledSpawner),
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
          Effect.forkScoped,
        )
        yield* Deferred.await(stalled)
        yield* Fiber.interrupt(interrupted)

        const timeoutStalled = yield* Deferred.make<void>()
        const timeoutSpawner = yield* makeMockObserverSpawner(f.containers, {
          socketPath,
          stallOnContainerId: f.containers[Candidate].containerId,
          stalledDeferred: timeoutStalled,
        })
        yield* Effect.gen(function* () {
          const timedFiber = yield* observeSizingReplayExecution(candidateRequest, candidateTarget, {
            dockerSocket: socketPath,
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, trackingFs),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, timeoutSpawner),
            Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
            Effect.exit,
            Effect.forkScoped,
          )
          yield* Deferred.await(timeoutStalled)
          yield* TestClock.adjust('10 minutes')
          expect(Exit.isFailure(yield* Fiber.join(timedFiber))).toBe(true)
        }).pipe(Effect.provide(TestClock.layer()))

        for (const path of captureDirs) expect(yield* fs.exists(path)).toBe(false)
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )
}, 30000)

test('compiled Node CLI supports trusted local-socket timed sizing observation while keeping offline output research-only and unattested', async () => {
  const f = await createTimedObservedSizingFixture({ usesEquityExecutionTape: true })
  const directory = await mkdtemp(join(tmpdir(), 'bayn-sizing-cli-obs-'))
  const socketServer = createServer()
  const socketPath = join(directory, 'd.sock')
  try {
    await new Promise<void>((resolve, reject) => {
      socketServer.once('error', reject)
      socketServer.listen(socketPath, () => resolve())
    })
    await symlink(join(import.meta.dir, '../../node_modules'), join(directory, 'node_modules'), 'dir')
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, '../system-assessment-command.ts')],
      target: 'node',
      outdir: directory,
      naming: 'assessment.mjs',
      external: ['tigerbeetle-node', '@platformatic/kafka'],
    })
    if (!built.success) throw new AggregateError(built.logs, 'CLI build failed')

    for (const [digest, bytes] of f.artifacts)
      await writeFile(join(directory, digest), bytes, { flag: 'wx', mode: 0o600 })
    const packetText = JSON.stringify({
      payload: f.payload,
      artifacts: [...f.artifacts.keys()].map((digest) => ({ sha256: digest, path: digest })),
    })
    const packetPath = join(directory, 'packet.json')
    await writeFile(packetPath, packetText, { flag: 'wx', mode: 0o600 })
    const observationText = JSON.stringify(f.observationInput)
    const observationPath = join(directory, 'observation.json')
    await writeFile(observationPath, observationText, { flag: 'wx', mode: 0o600 })

    const storeDir = join(directory, 'mock-store')
    const binDir = join(directory, 'bin')
    const logPath = join(directory, 'shim-calls.log')
    await Bun.$`mkdir -p ${storeDir} ${binDir}`
    const containerMeta: Record<string, unknown> = {}
    const imageMeta: Record<string, unknown> = {}
    const craneMeta: Record<string, Record<string, string>> = {}
    for (const record of Object.values(f.containers)) {
      const filesMap: Record<string, string> = {}
      let idx = 0
      for (const [containerPath, bytes] of Object.entries(record.files)) {
        const localFile = join(storeDir, `${record.containerId}-${idx++}.bin`)
        await writeFile(localFile, bytes)
        filesMap[containerPath] = localFile
      }
      containerMeta[record.containerId] = { inspection: record.inspection, files: filesMap }
      imageMeta[record.imageInspection.Id] = record.imageInspection
      const indexFile = join(storeDir, `${record.policy}-index.json`)
      const manifestFile = join(storeDir, `${record.policy}-manifest.json`)
      const configFile = join(storeDir, `${record.policy}-config.json`)
      const archiveFile = join(storeDir, `${record.policy}-archive.tar`)
      await writeFile(indexFile, Buffer.concat([record.image.indexBytes, Buffer.from('\n')]))
      await writeFile(manifestFile, Buffer.concat([record.image.manifestBytes, Buffer.from('\n')]))
      await writeFile(configFile, record.image.configBytes)
      await writeFile(archiveFile, record.image.archiveBytes)
      craneMeta[`${record.image.repository}@${record.image.imageDigest}`] = { manifest: indexFile }
      craneMeta[`${record.image.repository}@${record.image.manifestDigest}`] = {
        manifest: manifestFile,
        export: archiveFile,
      }
      craneMeta[`${record.image.repository}@${record.image.configDigest}`] = { blob: configFile }
    }
    const stateFile = join(storeDir, 'state.json')
    await writeFile(stateFile, JSON.stringify({ containers: containerMeta, images: imageMeta, crane: craneMeta }))

    const dockerShim = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ cmd: 'docker', args, dockerHost: process.env.DOCKER_HOST ?? null, dockerContext: process.env.DOCKER_CONTEXT ?? null }) + '\\n');
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
if (args[0] !== '--host' || !args[1]?.startsWith('unix://')) process.exit(2);
const rest = args.slice(2);
if (rest[0] === 'container' && rest[1] === 'inspect') {
  const rec = state.containers[rest[2]];
  if (!rec) process.exit(1);
  process.stdout.write(JSON.stringify([rec.inspection]));
  process.exit(0);
}
if (rest[0] === 'cp') {
  const [src, dest] = rest.slice(1);
  const at = src.indexOf(':');
  const id = src.slice(0, at);
  const p = src.slice(at + 1);
  const local = state.containers[id]?.files?.[p];
  if (!local) process.exit(1);
  fs.copyFileSync(local, dest);
  process.exit(0);
}
if (rest[0] === 'image' && rest[1] === 'inspect') {
  const img = state.images[rest[4]];
  if (!img) process.exit(1);
  process.stdout.write(JSON.stringify([img]));
  process.exit(0);
}
if (rest[0] === 'info') {
  process.stdout.write(JSON.stringify({ ID: 'cli-local-socket-daemon' }));
  process.exit(0);
}
process.exit(1);
`
    const craneShim = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ cmd: 'crane', args }) + '\\n');
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
const entry = state.crane[args[1]];
if (!entry) process.exit(1);
if (args[0] === 'manifest' && entry.manifest) {
  process.stdout.write(fs.readFileSync(entry.manifest));
  process.exit(0);
}
if (args[0] === 'blob' && entry.blob) {
  process.stdout.write(fs.readFileSync(entry.blob));
  process.exit(0);
}
if (args[0] === 'export' && entry.export) {
  fs.copyFileSync(entry.export, args[2]);
  process.exit(0);
}
process.exit(1);
`
    await writeFile(join(binDir, 'docker'), dockerShim, { mode: 0o755 })
    await writeFile(join(binDir, 'crane'), craneShim, { mode: 0o755 })
    await chmod(join(binDir, 'docker'), 0o755)
    await chmod(join(binDir, 'crane'), 0o755)

    const runCli = (args: readonly string[], extraEnv?: Record<string, string>) =>
      Bun.spawnSync(['node', join(directory, 'assessment.mjs'), ...args], {
        env: {
          PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
          HOME: directory,
          ...extraEnv,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      })

    // 1. Ordinary offline CLI remains research-only, UNATTESTED_OFFLINE_REPORT, and never spawns docker/crane.
    const offline = runCli([
      '--system-assess-sizing',
      packetPath,
      '--registration-sha256',
      f.registrationHash,
      '--packet-sha256',
      sha256(packetText),
    ])
    if (offline.exitCode !== 0) throw new Error(offline.stderr.toString())
    const offlineReport = JSON.parse(offline.stdout.toString()) as {
      scope: string
      qualification: string
      policies: { executionAttestation: { status: string; receiptHash: string | null } }[]
    }
    expect(offlineReport.scope).toBe('RESEARCH_ONLY')
    expect(offlineReport.qualification).toBe('NOT_ASSESSED')
    expect(
      offlineReport.policies.every(
        (row) =>
          row.executionAttestation.status === 'UNATTESTED_OFFLINE_REPORT' &&
          row.executionAttestation.receiptHash === null,
      ),
    ).toBe(true)
    expect(await Bun.file(logPath).exists()).toBe(false)

    // 2. Trusted observed CLI exercises docker at the local socket + crane + real python3 and emits attested timed report.
    const observed = runCli([
      '--system-assess-sizing',
      packetPath,
      '--registration-sha256',
      f.registrationHash,
      '--packet-sha256',
      sha256(packetText),
      '--observe-replay',
      observationPath,
      '--observation-sha256',
      sha256(observationText),
      '--docker-socket',
      socketPath,
    ])
    if (observed.exitCode !== 0) throw new Error(observed.stderr.toString())
    const observedReport = JSON.parse(observed.stdout.toString()) as {
      scope: string
      qualification: string
      policies: { executionAttestation: { status: string; receiptHash: string | null } }[]
    }
    expect(observedReport.scope).toBe('RESEARCH_ONLY')
    expect(observedReport.qualification).toBe('NOT_ASSESSED')
    expect(
      observedReport.policies.every(
        (row) =>
          row.executionAttestation.status === 'TRUSTED_CONTAINER_DAEMON_OBSERVATION' &&
          typeof row.executionAttestation.receiptHash === 'string',
      ),
    ).toBe(true)
    expect(new Set(observedReport.policies.map((row) => row.executionAttestation.receiptHash)).size).toBe(3)
    const loggedCalls = (await Bun.file(logPath).text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { cmd: string; args: string[]; dockerHost?: string | null })
    const dockerLogs = loggedCalls.filter((entry) => entry.cmd === 'docker')
    expect(dockerLogs.length).toBeGreaterThan(0)
    expect(
      dockerLogs.every(
        (entry) =>
          entry.args[0] === '--host' &&
          entry.args[1] === `unix://${socketPath}` &&
          entry.dockerHost === `unix://${socketPath}`,
      ),
    ).toBe(true)
    expect(loggedCalls.some((entry) => entry.cmd === 'crane')).toBe(true)

    // 3. CLI denial cases: conflicting DOCKER_HOST, embedded receipts, tampered observation hash, non-socket path, tampered pass log.
    const hijackEnv = runCli(
      [
        '--system-assess-sizing',
        packetPath,
        '--registration-sha256',
        f.registrationHash,
        '--packet-sha256',
        sha256(packetText),
        '--observe-replay',
        observationPath,
        '--observation-sha256',
        sha256(observationText),
        '--docker-socket',
        socketPath,
      ],
      { DOCKER_HOST: 'tcp://attacker.example:2375' },
    )
    expect(hijackEnv.exitCode).not.toBe(0)
    expect(hijackEnv.stdout.toString()).not.toContain('TRUSTED_CONTAINER_DAEMON_OBSERVATION')
    expect(hijackEnv.stderr.toString()).toContain('DOCKER_HOST')

    const embeddedPacketText = JSON.stringify({
      payload: { ...f.payload, attestedExecutions: [] },
      artifacts: [...f.artifacts.keys()].map((digest) => ({ sha256: digest, path: digest })),
    })
    const embeddedPacketPath = join(directory, 'embedded-packet.json')
    await writeFile(embeddedPacketPath, embeddedPacketText, { flag: 'wx', mode: 0o600 })
    const embeddedDenial = runCli([
      '--system-assess-sizing',
      embeddedPacketPath,
      '--registration-sha256',
      f.registrationHash,
      '--packet-sha256',
      sha256(embeddedPacketText),
    ])
    expect(embeddedDenial.exitCode).not.toBe(0)
    expect(embeddedDenial.stdout.toString()).not.toContain('bayn.jev-sizing-research-report.v1')
    expect(embeddedDenial.stdout.toString()).not.toContain('TRUSTED_CONTAINER_DAEMON_OBSERVATION')

    const forgedObsCliText = JSON.stringify({ ...f.observationInput, receipts: {} })
    const forgedObsCliPath = join(directory, 'forged-observation.json')
    await writeFile(forgedObsCliPath, forgedObsCliText, { flag: 'wx', mode: 0o600 })
    const forgedObsDenial = runCli([
      '--system-assess-sizing',
      packetPath,
      '--registration-sha256',
      f.registrationHash,
      '--packet-sha256',
      sha256(packetText),
      '--observe-replay',
      forgedObsCliPath,
      '--observation-sha256',
      sha256(forgedObsCliText),
      '--docker-socket',
      socketPath,
    ])
    expect(forgedObsDenial.exitCode).not.toBe(0)
    expect(forgedObsDenial.stdout.toString()).not.toContain('bayn.jev-sizing-research-report.v1')
    expect(forgedObsDenial.stdout.toString()).not.toContain('TRUSTED_CONTAINER_DAEMON_OBSERVATION')

    const wrongObsHash = runCli([
      '--system-assess-sizing',
      packetPath,
      '--registration-sha256',
      f.registrationHash,
      '--packet-sha256',
      sha256(packetText),
      '--observe-replay',
      observationPath,
      '--observation-sha256',
      '0'.repeat(64),
      '--docker-socket',
      socketPath,
    ])
    expect(wrongObsHash.exitCode).not.toBe(0)
    expect(wrongObsHash.stderr.toString()).toContain('differs from its pinned digest')

    const regularFilePath = join(directory, 'plain.sock')
    await writeFile(regularFilePath, 'not-a-socket')
    const plainSocketDenial = runCli([
      '--system-assess-sizing',
      packetPath,
      '--registration-sha256',
      f.registrationHash,
      '--packet-sha256',
      sha256(packetText),
      '--observe-replay',
      observationPath,
      '--observation-sha256',
      sha256(observationText),
      '--docker-socket',
      regularFilePath,
    ])
    expect(plainSocketDenial.exitCode).not.toBe(0)
    expect(plainSocketDenial.stderr.toString()).toContain('not a local Unix domain socket')

    const candidateFiles = (containerMeta[f.containers[Candidate].containerId] as { files: Record<string, string> })
      .files
    const candidatePassFile = candidateFiles['/result/run/passes.ndjson.gz']
    if (candidatePassFile === undefined) throw new Error('Missing mock pass log path')
    await writeFile(candidatePassFile, gzipSync('tampered-cli-pass-log\n'))
    const tamperedPassCli = runCli([
      '--system-assess-sizing',
      packetPath,
      '--registration-sha256',
      f.registrationHash,
      '--packet-sha256',
      sha256(packetText),
      '--observe-replay',
      observationPath,
      '--observation-sha256',
      sha256(observationText),
      '--docker-socket',
      socketPath,
    ])
    expect(tamperedPassCli.exitCode).not.toBe(0)
    expect(tamperedPassCli.stdout.toString()).not.toContain('bayn.jev-sizing-research-report.v1')
    expect(tamperedPassCli.stdout.toString()).not.toContain('TRUSTED_CONTAINER_DAEMON_OBSERVATION')
  } finally {
    await new Promise<void>((resolve) => {
      socketServer.close(() => resolve())
    })
    await rm(directory, { recursive: true, force: true })
  }
}, 30000)
