import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Schema } from 'effect'

const service = fileURLToPath(new URL('..', import.meta.url))
if (process.argv.length !== 2) throw Error('Usage: bun run --filter @proompteng/bayn verify:tla')
const models = join(service, 'formal/tla')
const pin = Schema.decodeUnknownSync(
  Schema.Struct({
    version: Schema.String,
    sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
    releaseAssetId: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
)(JSON.parse(readFileSync(join(models, 'toolchain.json'), 'utf8')))
const cache = join(service, 'node_modules/.cache/bayn-tla')
mkdirSync(cache, { recursive: true })
const jar = join(cache, `tla2tools-${pin.version}.jar`)
const digest = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
if (!existsSync(jar)) {
  const download = mkdtempSync(join(cache, 'download-'))
  try {
    const temporaryJar = join(download, 'tla2tools.jar')
    const result = Bun.spawnSync(
      [
        'curl',
        '--fail',
        '--location',
        '--retry',
        '3',
        '--output',
        temporaryJar,
        `https://github.com/tlaplus/tlaplus/releases/download/v${pin.version}/tla2tools.jar`,
      ],
      { stdout: 'inherit', stderr: 'inherit' },
    )
    if (result.exitCode !== 0) throw Error('Could not download the pinned TLC checker')
    if (digest(temporaryJar) !== pin.sha256) throw Error('Downloaded TLC checksum does not match toolchain.json')
    renameSync(temporaryJar, jar)
  } finally {
    rmSync(download, { recursive: true, force: true })
  }
}
if (digest(jar) !== pin.sha256) throw Error('Cached TLC checksum does not match toolchain.json')

const suppliedOutput = process.env['BAYN_TLA_OUTPUT_DIR']
const output = suppliedOutput ?? mkdtempSync(join(tmpdir(), 'bayn-tla-'))
if (suppliedOutput !== undefined && existsSync(output) && readdirSync(output).length > 0)
  throw Error('BAYN_TLA_OUTPUT_DIR must be empty to retain an isolated verification run')
mkdirSync(output, { recursive: true })
console.log(`TLC ${pin.version}; results: ${output}`)
writeFileSync(join(output, 'toolchain.json'), `${JSON.stringify(pin, null, 2)}\n`)

const check = (name: string, directory: string, expectedViolation?: string) => {
  const result = Bun.spawnSync(
    [
      'java',
      '-Xmx1g',
      '-XX:+UseParallelGC',
      '-cp',
      jar,
      'tlc2.TLC',
      '-workers',
      '1',
      '-fp',
      '0',
      '-view',
      '-metadir',
      join(directory, 'metadata'),
      '-dump',
      join(directory, name),
      '-config',
      join(directory, `${name}.cfg`),
      `${name}.tla`,
    ],
    { cwd: directory, stdout: 'pipe', stderr: 'pipe' },
  )
  const log = result.stdout.toString() + result.stderr.toString()
  writeFileSync(join(directory, 'tlc.log'), log)
  if (expectedViolation === undefined) {
    if (result.exitCode !== 0 || !log.includes('Model checking completed. No error has been found.')) {
      console.error(log)
      throw Error(`${name} model checking failed; retained ${directory}`)
    }
    console.log(`${name}: ${log.match(/^\d+ states generated,.*$/m)?.[0] ?? 'state count missing'}`)
  } else {
    if (result.exitCode === 0 || !log.includes(expectedViolation)) {
      console.error(log)
      throw Error(`${name} did not detect the expected violation: ${expectedViolation}`)
    }
    console.log(`${name}: detected ${expectedViolation}`)
  }
}

for (const name of [
  'Controller',
  'EntryRecovery',
  'MutationLedger',
  'RecoveryScheduler',
  'CancellationAdmission',
  'PositionExitLiveness',
  'BrokerExecutionRaces',
  'SelfImprovementGate',
]) {
  const directory = join(output, name)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, `${name}.tla`), readFileSync(join(models, `${name}.tla`)))
  writeFileSync(join(directory, `${name}.cfg`), readFileSync(join(models, `${name}.cfg`)))
  check(name, directory)
}

const faults = [
  {
    model: 'CancellationAdmission',
    name: 'stale-cancellation-admission',
    before: 'Admit == /\\ CanAdmit',
    after: 'Admit == /\\ phase = "Read"',
    violation: 'Invariant NoUnauthorizedStart is violated.',
  },
  {
    model: 'RecoveryScheduler',
    name: 'stopped-recovery',
    before: "scheduled' = IF dependencyReady THEN FALSE ELSE TRUE",
    after: "scheduled' = IF dependencyReady THEN FALSE ELSE recoveryWindow < MaximumRecoveryWindow",
    violation: 'Invariant RecoveryScheduled is violated.',
  },
  {
    model: 'RecoveryScheduler',
    name: 'unfair-recovery-delivery',
    before: ' /\\ WF_vars(Deliver)',
    after: '',
    violation: 'Temporal properties were violated.',
  },
  {
    model: 'Controller',
    name: 'stale-completion',
    before: 'inFlight /\\ CanComplete /\\ sequence < 2',
    after: 'inFlight /\\ sequence < 2',
    violation: 'Invariant NoStaleCommit is violated.',
  },
  {
    model: 'EntryRecovery',
    name: 'missed-short-retry',
    before: 'ContinuationDelay == IF WithinAdmission /\\ ExpiredWork THEN RetryDelay',
    after: 'ContinuationDelay == IF WithinAdmission /\\ ExpiredWork THEN NormalDelay',
    violation: 'Invariant CappedRetries is violated.',
  },
  {
    model: 'EntryRecovery',
    name: 'changed-eligibility-deadline',
    before: 'THEN EligibilityAt - now ELSE 0',
    after: 'THEN RetryDelay ELSE 0',
    violation: 'Invariant EligibilityDeadlineIsOriginal is violated.',
  },
  {
    model: 'EntryRecovery',
    name: 'ordinary-source-polling',
    before: 'ContinuationDelay == IF WithinAdmission /\\ ExpiredWork THEN RetryDelay',
    after: 'ContinuationDelay == IF WithinAdmission /\\ (ExpiredWork \\/ mode = "STREAM") THEN RetryDelay',
    violation: 'Invariant UnknownSourcesDoNotPoll is violated.',
  },
  {
    model: 'EntryRecovery',
    name: 'stopped-clock',
    before: ' /\\ WF_vars(Tick)',
    after: '',
    violation: 'Temporal properties were violated.',
  },
  {
    model: 'EntryRecovery',
    name: 'stranded-second-unbound',
    before: ' /\\ WF_vars(ExpireSecondUnbound)',
    after: '',
    violation: 'Temporal properties were violated.',
  },
  {
    model: 'MutationLedger',
    name: 'duplicate-dispatch',
    before: 'Start == /\\ MayStart',
    after: 'Start == /\\ AuthorityAllowed /\\ starts < 2',
    violation: 'Invariant NoDuplicateDispatch is violated.',
  },
  {
    model: 'MutationLedger',
    name: 'unauthorized-dispatch',
    before: 'Start == /\\ MayStart',
    after: 'Start == /\\ phase = "NONE"',
    violation: 'Invariant NoUnauthorizedStart is violated.',
  },
  {
    model: 'MutationLedger',
    name: 'duplicate-posting',
    before: "postedA' = IF postedA = 0 THEN 1 ELSE postedA",
    after: "postedA' = postedA + 1",
    violation: 'Invariant NoDuplicatePosting is violated.',
  },
  {
    model: 'MutationLedger',
    name: 'premature-submit-start-recovery',
    before:
      'CanRecoverStart == IF operation = "SUBMIT" /\\ phase = "SUBMIT_STARTED" THEN submitClock >= 1 /\\ ~SubmitLeaseActive ELSE TRUE',
    after: 'CanRecoverStart == IF operation = "SUBMIT" /\\ phase = "SUBMIT_STARTED" THEN submitClock >= 1 ELSE TRUE',
    violation: 'Invariant NoPrematureStartRecovery is violated.',
  },
  {
    model: 'MutationLedger',
    name: 'leaked-submit-lease-after-outcome',
    before: '           /\\ submitLease\' = IF operation = "SUBMIT" THEN "NONE" ELSE submitLease',
    after: "           /\\ submitLease' = submitLease",
    violation: 'Invariant SubmitLeaseMatchesStarted is violated.',
  },
  {
    model: 'PositionExitLiveness',
    name: 'unsuppressed-expired-close-wake',
    before: "  /\\ marketWakeSuppressed' = TRUE",
    after: "  /\\ marketWakeSuppressed' = FALSE",
    violation: 'Invariant ExpiredLeaseSuppressesMarketWakes is violated.',
  },
  {
    model: 'PositionExitLiveness',
    name: 'unfair-close-clock',
    before: ' /\\ WF_vars(Tick)',
    after: '',
    violation: 'Temporal properties were violated.',
  },
  {
    model: 'PositionExitLiveness',
    name: 'skip-healthy-exit-until-expiry',
    before: '        /\\ ~(now + 1 = LeaseEnd /\\ brokerCutReady /\\ closeAttempts <= now)\n',
    after: '',
    violation: 'Temporal properties were violated.',
  },
  {
    model: 'PositionExitLiveness',
    name: 'unfair-healthy-exit-attempt',
    before: ' /\\ WF_vars(AttemptExit)',
    after: '',
    violation: 'Temporal properties were violated.',
  },
  {
    model: 'PositionExitLiveness',
    name: 'sibling-wait-blocks-partial-stop',
    before: 'EffectiveExitAction == IF partialStopResidual /\\ siblingWaiting THEN "LIQUIDATE" ELSE "LIQUIDATE"',
    after: 'EffectiveExitAction == IF partialStopResidual /\\ siblingWaiting THEN "WAIT" ELSE "LIQUIDATE"',
    violation: 'Invariant PartialStopNotBlockedBySiblingWait is violated',
  },
  {
    model: 'PositionExitLiveness',
    name: 'close-due-downgrades-to-held',
    before: "  /\\ closeDueDowngradedToHeld' = FALSE",
    after: "  /\\ closeDueDowngradedToHeld' = (now >= MandatoryExitAt)",
    violation: 'Invariant CloseDueNeverDowngradesToHeld is violated.',
  },
  {
    model: 'BrokerExecutionRaces',
    name: 'unguarded-close-only-under-kill',
    before: '  /\\ IF closeOnly THEN ReducesPosition ELSE ~killed',
    after: '  /\\ (closeOnly \\/ ~killed)',
    violation: 'Invariant NoRiskIncreasingCloseUnderKill is violated.',
  },
  {
    model: 'BrokerExecutionRaces',
    name: 'silent-unreconciled-async-fill',
    before:
      '  /\\ brokerPhase = "SUBMIT_UNKNOWN"\n  /\\ brokerPhase\' = "FILLED"\n  /\\ position\' = position + SignedDelta\n  /\\ reconcileRequired\' = TRUE',
    after:
      '  /\\ brokerPhase = "SUBMIT_UNKNOWN"\n  /\\ brokerPhase\' = "FILLED"\n  /\\ position\' = position + SignedDelta\n  /\\ reconcileRequired\' = FALSE',
    violation: 'Invariant UnreconciledFillRequiresReconciliation is violated.',
  },
  {
    model: 'BrokerExecutionRaces',
    name: 'false-kill-during-active-submit-lease',
    before: '  (brokerPhase = "SUBMIT_STARTED" /\\ submitLease # "ACTIVE") \\/ brokerPhase = "SUBMIT_UNKNOWN"',
    after: '  brokerPhase = "SUBMIT_STARTED" \\/ brokerPhase = "SUBMIT_UNKNOWN"',
    violation: 'Invariant NoFalseKillDuringActiveSubmitLease is violated.',
  },
  {
    model: 'BrokerExecutionRaces',
    name: 'premature-recovery-during-active-submit-lease',
    before: '  /\\ brokerPhase = "SUBMIT_STARTED"\n  /\\ submitLease = "EXPIRED"',
    after: '  /\\ brokerPhase = "SUBMIT_STARTED"\n  /\\ submitLease \\in {"ACTIVE", "EXPIRED"}',
    violation: 'Invariant NoPrematureRecoveryDuringActiveLease is violated.',
  },
  {
    model: 'SelfImprovementGate',
    name: 'stale-epoch-promotion',
    before: '  /\\ reqEpoch = killEpoch\n',
    after: '',
    violation: 'Invariant RevocationFencesNewRisk is violated.',
  },
  {
    model: 'SelfImprovementGate',
    name: 'mutated-policy-reuses-certificate',
    before: `MutatePolicy(s) ==
  /\\ manifestGen[s] = 0
  /\\ manifestGen' = [manifestGen EXCEPT ![s] = 1]
  /\\ evidenceApplied' = [evidenceApplied EXCEPT ![s] = FALSE]
  /\\ liveAuthorized' = [liveAuthorized EXCEPT ![s] = FALSE]
  /\\ alloc' = [alloc EXCEPT ![s] = 0]
  /\\ state' = [state EXCEPT ![s] = IF pendingExposure[s] > 0 THEN "Draining" ELSE "PaperShadow"]
  /\\ symbolOwner' = IF pendingExposure[s] > 0 THEN s ELSE IF symbolOwner = s THEN "NONE" ELSE symbolOwner`,
    after: `MutatePolicy(s) ==
  /\\ manifestGen[s] = 0
  /\\ manifestGen' = [manifestGen EXCEPT ![s] = 1]
  /\\ evidenceApplied' = evidenceApplied
  /\\ liveAuthorized' = liveAuthorized
  /\\ alloc' = alloc
  /\\ state' = state
  /\\ symbolOwner' = symbolOwner`,
    violation: 'Invariant EvidenceMatchesCandidate is violated.',
  },
  {
    model: 'SelfImprovementGate',
    name: 'release-symbol-while-draining',
    before: `DecayDemote(s) ==
  /\\ state[s] \\in {"AuthorizedMicro", "Qualified", "CapitalAuthorized"}
  /\\ liveAuthorized' = [liveAuthorized EXCEPT ![s] = FALSE]
  /\\ alloc' = [alloc EXCEPT ![s] = 0]
  /\\ state' = [state EXCEPT ![s] = IF pendingExposure[s] > 0 THEN "Draining" ELSE "Retired"]
  /\\ symbolOwner' = IF pendingExposure[s] > 0 THEN s ELSE IF symbolOwner = s THEN "NONE" ELSE symbolOwner`,
    after: `DecayDemote(s) ==
  /\\ state[s] \\in {"AuthorizedMicro", "Qualified", "CapitalAuthorized"}
  /\\ liveAuthorized' = [liveAuthorized EXCEPT ![s] = FALSE]
  /\\ alloc' = [alloc EXCEPT ![s] = 0]
  /\\ state' = [state EXCEPT ![s] = IF pendingExposure[s] > 0 THEN "Draining" ELSE "Retired"]
  /\\ symbolOwner' = IF symbolOwner = s THEN "NONE" ELSE symbolOwner`,
    violation: 'Invariant DrainingRetainsOwnership is violated.',
  },
  {
    model: 'SelfImprovementGate',
    name: 'unbounded-micro-experiment',
    before: '  /\\ ExpReserved + targetWeight <= MaxExpBudget\n',
    after: '',
    violation: 'Invariant AggregateExperimentBudget is violated.',
  },
  {
    model: 'SelfImprovementGate',
    name: 'paper-mints-live-authority',
    before: `QualifyPaper(s) ==
  /\\ state[s] \\in {"PaperShadow", "AuthorizedMicro"}
  /\\ evidenceApplied[s] = TRUE
  /\\ evidenceGen[s] = manifestGen[s]
  /\\ state' = [state EXCEPT ![s] = "Qualified"]
  /\\ alloc' = [alloc EXCEPT ![s] = 0]
  /\\ symbolOwner' = IF pendingExposure[s] > 0 THEN s ELSE IF symbolOwner = s THEN "NONE" ELSE symbolOwner
  /\\ UNCHANGED <<manifestGen, evidenceGen, evidenceApplied, pendingExposure, allocEpoch, killEpoch, globalKilled, liveAuthorized, floorEpoch, marketAvailable>>`,
    after: `QualifyPaper(s) ==
  /\\ state[s] \\in {"PaperShadow", "AuthorizedMicro"}
  /\\ evidenceApplied[s] = TRUE
  /\\ evidenceGen[s] = manifestGen[s]
  /\\ state' = [state EXCEPT ![s] = "Qualified"]
  /\\ alloc' = [alloc EXCEPT ![s] = 0]
  /\\ liveAuthorized' = [liveAuthorized EXCEPT ![s] = TRUE]
  /\\ symbolOwner' = IF pendingExposure[s] > 0 THEN s ELSE IF symbolOwner = s THEN "NONE" ELSE symbolOwner
  /\\ UNCHANGED <<manifestGen, evidenceGen, evidenceApplied, pendingExposure, allocEpoch, killEpoch, globalKilled, floorEpoch, marketAvailable>>`,
    violation: 'Invariant PaperCannotMintLiveAuthority is violated.',
  },
  {
    model: 'SelfImprovementGate',
    name: 'allocate-while-global-killed',
    before: `AuthorizeMicroExperiment(s, targetWeight) ==
  /\\ state[s] = "PaperShadow"
  /\\ globalKilled = FALSE`,
    after: `AuthorizeMicroExperiment(s, targetWeight) ==
  /\\ state[s] = "PaperShadow"`,
    violation: 'Invariant KillDominatesAllocation is violated.',
  },
]
for (const fault of faults) {
  const directory = join(output, fault.name)
  mkdirSync(directory, { recursive: true })
  const original = readFileSync(join(models, `${fault.model}.tla`), 'utf8')
  if (original.split(fault.before).length !== 2)
    throw Error(`Fault injection no longer identifies one guard: ${fault.name}`)
  writeFileSync(join(directory, `${fault.model}.tla`), original.replace(fault.before, fault.after))
  writeFileSync(join(directory, `${fault.model}.cfg`), readFileSync(join(models, `${fault.model}.cfg`)))
  check(fault.model, directory, fault.violation)
}

const conformance = Bun.spawnSync([process.execPath, 'test', 'formal/conformance/tla.test.ts'], {
  cwd: service,
  env: { ...process.env, BAYN_TLA_STATE_DIRECTORY: output },
  stdout: 'inherit',
  stderr: 'inherit',
})
if (conformance.exitCode !== 0) throw Error(`TLC production conformance failed; retained ${output}`)

const productionFaults = [
  {
    name: 'expired-cancellation-admission',
    file: 'src/execution/mutations/decisions.ts',
    before: '    admittedAt < validUntil &&\n',
    after: '',
    test: 'expired entry cancellation rechecks current authority, identity and freshness at admission',
  },
  {
    name: 'changed-cancellation-authority',
    file: 'src/execution/mutations/decisions.ts',
    before: '    admission.authorityVersion === facts.authorityVersion &&\n',
    after: '',
    test: 'expired entry cancellation rechecks current authority, identity and freshness at admission',
  },
  {
    name: 'truncated-recovery-counter',
    file: 'src/execution/controller.ts',
    before: 'Math.min(current + 1, executionControllerMaximumRecoveryWindow)',
    after: 'Math.min(current + 1, executionControllerMaximumRecoveryWindow - 1)',
    test: 'recovery window transitions retain bounded production counters at saturation',
  },
  {
    name: 'stale-completion',
    file: 'src/execution/controller.ts',
    before: "        COMPLETE: { guard: 'ownsCompletion', target: 'Active' },",
    after: "        COMPLETE: 'Active',",
    test: 'controller delivery and completion guards reject stale epochs, sequences and worker sources',
  },
  {
    name: 'missed-short-retry',
    file: 'src/observe-composition/recovery-driver.ts',
    before: '      ? 1\n      : undefined',
    after: '      ? normalDelayMs\n      : undefined',
    test: 'stream waits and named timers retain the original admission, binding and eligibility deadlines',
  },
  {
    name: 'changed-eligibility-deadline',
    file: 'src/observe-composition/recovery-driver.ts',
    before: '    ? remainingMs\n    : undefined',
    after: '    ? normalDelayMs\n    : undefined',
    test: 'stream waits and named timers retain the original admission, binding and eligibility deadlines',
  },
  {
    name: 'ordinary-source-polling',
    file: 'src/observe-composition/recovery-driver.ts',
    before: '    result.readiness.availableAt === undefined\n  )\n    return undefined',
    after: '    result.readiness.availableAt === undefined\n  )\n    return 1',
    test: 'stream waits and named timers retain the original admission, binding and eligibility deadlines',
  },
  {
    name: 'duplicate-dispatch',
    file: 'src/execution/mutations/decisions.ts',
    before: "  if (existing === undefined) return Result.succeed({ _tag: 'BeginMutation' })",
    after: "  return Result.succeed({ _tag: 'BeginMutation' })",
    test: 'mutation authority, immutable start replay and every reachable outcome agree with production',
  },
  {
    name: 'unauthorized-dispatch',
    file: 'src/execution/mutations/decisions.ts',
    before: '    observeCeiling: ({ event }) => event.authority.maximum !== Authority.Execution,',
    after: '    observeCeiling: () => false,',
    test: 'mutation authority, immutable start replay and every reachable outcome agree with production',
  },
  {
    name: 'operator-hold-close',
    file: 'src/execution/mutations/decisions.ts',
    before: '      isExecutionMandateRecoveryRestriction(event.authority.reason),',
    after: '      true,',
    test: 'mutation authority, immutable start replay and every reachable outcome agree with production',
  },
  {
    name: 'corrupt-ledger-amount',
    file: 'src/ledger-plan/verification.ts',
    before: '  actual.amount === expected.amount &&\n',
    after: '',
    test: 'every reachable partial ledger posting uses production preflight and exact metadata verification',
  },
  {
    name: 'unsuppressed-close-window-expiry',
    file: 'src/execution/controller.ts',
    before: "    (observation.waitReason === 'CLOSE_WINDOW_EXPIRED' ||\n",
    after: '    (false ||\n',
    test: 'position exit liveness throttles unavailable close data and suppresses expired close-window wakes',
  },
  {
    name: 'close-due-leg-settled-downgrade-to-held',
    file: 'src/observe-composition/cycle-scheduler-machines.ts',
    before: "          { guard: 'closureLegSettledWhileCloseDue', target: 'AwaitingReconciliation' },",
    after: "          { guard: 'closureLegSettledWhileCloseDue', target: 'ReturnHeld' },",
    test: 'position exit liveness throttles unavailable close data and suppresses expired close-window wakes',
  },
  {
    name: 'stranded-concurrent-unbound-expiry',
    file: 'src/observe-composition/cycle-scheduler-machines.ts',
    before: "          { guard: 'hasExpiredUnbound', target: 'TerminalizeExpiredUnbound' },",
    after: "          { guard: 'hasExpiredUnbound', target: 'AdvanceActiveUnbound' },",
    test: 'stream waits and named timers retain the original admission, binding and eligibility deadlines',
  },
  {
    name: 'wrong-side-short-protection-close',
    file: 'src/execution/protection-close-basis.ts',
    before: '      : intent.side === OrderSide.Buy && quantity <= -inventory)',
    after: '      : quantity <= -inventory)',
    test: 'broker execution races enforce signed position reduction on both long and short close orders',
  },
  {
    name: 'ignore-submit-lease-in-recovery-delay',
    file: 'src/execution/coordinator-decisions.ts',
    before:
      '        const eligibleMillis =\n          leaseEligibleMillis !== undefined && leaseEligibleMillis > consistencyEligibleMillis\n            ? leaseEligibleMillis\n            : consistencyEligibleMillis',
    after: '        const eligibleMillis = consistencyEligibleMillis',
    test: 'mutation authority, immutable start replay and every reachable outcome agree with production',
  },
  {
    name: 'ignore-submit-lease-in-reconciliation-comparison',
    file: 'src/reconciliation/broker-order-comparison.ts',
    before:
      '  return reconciledAtMs !== undefined && leaseExpiresAtMs !== undefined && reconciledAtMs < leaseExpiresAtMs',
    after: '  return false',
    test: 'broker execution races enforce signed position reduction on both long and short close orders',
  },
  {
    name: 'bypass-aggregate-experiment-cap',
    file: 'src/compounding/meta-allocator.ts',
    before: '  const expBudget = globalKillActive ? 0n : minBigInt(totalCap, aggregateExperimentCap)',
    after: '  const expBudget = globalKillActive ? 0n : totalCap',
    test: 'self-improvement gate enforces aggregate experiment budget, kill dominance and disjoint symbol ownership',
  },
  {
    name: 'ignore-global-kill',
    file: 'src/compounding/meta-allocator.ts',
    before: '  const globalKillActive = request.globalKill',
    after: '  const globalKillActive = false',
    test: 'self-improvement gate enforces aggregate experiment budget, kill dominance and disjoint symbol ownership',
  },
  {
    name: 'allow-overlapping-symbol-writers',
    file: 'src/compounding/meta-allocator.ts',
    before: '        if (existing !== undefined && existing !== sleeve.sleeveId) {',
    after: '        if (false && existing !== undefined && existing !== sleeve.sleeveId) {',
    test: 'self-improvement gate enforces aggregate experiment budget, kill dominance and disjoint symbol ownership',
  },
]
for (const fault of productionFaults) {
  const directory = join(output, `production-${fault.name}`)
  mkdirSync(directory)
  const source = join(service, fault.file)
  const originalHash = digest(source)
  const preload = join(directory, 'preload.ts')
  const marker = `BAYN_PRODUCTION_MUTATION_APPLIED:${fault.name}`
  const modulePattern = `${fault.file.replaceAll('.', '\\.')}$`
  // A child-only loader changes the real module without exposing other processes to a mutated source file.
  writeFileSync(
    preload,
    `import { plugin } from 'bun'
import { readFileSync } from 'node:fs'
plugin({
  name: ${JSON.stringify(fault.name)},
  setup(build) {
    build.onLoad({ filter: new RegExp(${JSON.stringify(modulePattern)}) }, ({ path }) => {
      if (path !== ${JSON.stringify(source)}) throw Error('Mutation resolved a different production module')
      const before = ${JSON.stringify(fault.before)}
      const original = readFileSync(path, 'utf8')
      if (original.split(before).length !== 2) throw Error('Mutation no longer identifies one production guard')
      console.error(${JSON.stringify(marker)})
      return { contents: original.replace(before, ${JSON.stringify(fault.after)}), loader: 'ts' }
    })
  },
})
`,
  )
  const result = Bun.spawnSync(
    [
      process.execPath,
      'test',
      '--preload',
      preload,
      'formal/conformance/tla.test.ts',
      '--test-name-pattern',
      fault.test,
    ],
    {
      cwd: service,
      env: { ...process.env, NO_COLOR: '1', BAYN_TLA_STATE_DIRECTORY: output },
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 60_000,
    },
  )
  const log = result.stdout.toString() + result.stderr.toString()
  writeFileSync(join(directory, 'test.log'), log)
  if (digest(source) !== originalHash) throw Error(`Production source changed during ${fault.name}`)
  if (
    result.exitCode !== 1 ||
    log.split(marker).length !== 2 ||
    !log.includes(`(fail) TLC reachable states conform to production > ${fault.test}`) ||
    !log.includes('error: expect(received).toBe(expected)')
  ) {
    console.error(log)
    throw Error(`Production conformance did not detect ${fault.name}; retained ${directory}`)
  }
  writeFileSync(
    join(directory, 'source.json'),
    `${JSON.stringify({ file: fault.file, sha256: originalHash, test: fault.test }, null, 2)}\n`,
  )
  console.log(`${fault.name}: production conformance rejected the injected defect`)
}
if (suppliedOutput === undefined) rmSync(output, { recursive: true, force: true })
