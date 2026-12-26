import { afterAll, beforeAll, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { Effect, Redacted } from 'effect'

import { PostgresClientLive } from '../../db/postgres-client'
import { postgresMigrations } from '../../db/postgres-migrations'
import { baynTestPostgresUrl, baynTestTigerBeetleAddress } from '../../test-environment.test-support'
import { prepareClonedPostgres, type PostgresTestTemplate } from '../../testing/postgres-template.test-support'

const durableTest = baynTestPostgresUrl === undefined || baynTestTigerBeetleAddress === undefined ? test.skip : test

export const runtimeScenarios = {
  'approved-expiry-recovery': 2,
  'approved-expiry-manual-hold': 1,
  'approved-expiry-rollback': 1,
  'entry-lease-expires-during-bind': 2,
  'entry-lease-expires-at-commit': 2,
  fill: 2,
  'ablation-fill': 2,
  'momentum-fill': 1,
  'pure-etf-sandbox-bootstrap': 1,
  'momentum-latency-valid': 1,
  'momentum-latency-expired': 2,
  'momentum-partial-exit-reentry': 1,
  fallback: 1,
  'missing-benchmark': 2,
  'missing-candidate': 1,
  'no-trade': 1,
  'no-trade-with-excluded-source': 1,
  'no-trade-finalization': 2,
  'closed-calendar': 2,
  'failed-model-response': 1,
  recovery: 1,
  'recovery-filled': 1,
  'accepted-cancel-terminal': 2,
  'accepted-cancel-open': 2,
  'accepted-cancel-lookup-failed': 1,
  'early-exit': 2,
  'partial-exit-reentry': 2,
  'partial-exit-reentry-protection-proof': 1,
  'partial-exit-reentry-protection-capture-race': 1,
  'partial-exit-reentry-protection-capture-expiry': 2,
  'partial-exit-reentry-protection-admission-race': 2,
  'partial-exit-reentry-protection-transmission-race': 2,
  'measured-exit': 2,
  'measured-bootstrap-delay': 2,
  'measured-partial-entry-reentry': 2,
  'measured-clock-delay-reentry': 1,
  'measured-slipped-exit-reentry': 1,
  'measured-entry-expired': 1,
  'measured-zero-fill-reentry': 1,
  'measured-submit-expired-reentry': 1,
  'latency-stress-valid': 1,
  'latency-stress-expired': 2,
  'operator-held-replay': 1,
  'operator-after-system-replay': 2,
  'reconciliation-idle-recovery': 2,
} as const satisfies Record<string, 1 | 2>

export type RuntimeScenario = keyof typeof runtimeScenarios

export const classifyRuntimeScenario = (mode: RuntimeScenario) => {
  const protectionCaptureExpiry = mode === 'partial-exit-reentry-protection-capture-expiry'
  const protectionCaptureRace = mode === 'partial-exit-reentry-protection-capture-race' || protectionCaptureExpiry
  const useProtectionProof = mode === 'partial-exit-reentry-protection-proof' || protectionCaptureRace
  const protectionAdmissionRace = mode === 'partial-exit-reentry-protection-admission-race'
  const protectionTransmissionRace = mode === 'partial-exit-reentry-protection-transmission-race'
  const protectionDenied = protectionTransmissionRace || protectionCaptureExpiry
  const protectionProofScenario = useProtectionProof || protectionAdmissionRace || protectionTransmissionRace
  const ablation = mode === 'ablation-fill'
  const momentum = mode.startsWith('momentum-')
  const scenario =
    mode === 'momentum-latency-valid'
      ? 'latency-stress-valid'
      : mode === 'momentum-latency-expired'
        ? 'latency-stress-expired'
        : mode === 'momentum-partial-exit-reentry' || protectionProofScenario
          ? 'partial-exit-reentry'
          : ablation || momentum
            ? 'fill'
            : mode
  const untouchedExpiry = scenario.startsWith('approved-expiry-')
  const acceptedCancel = scenario.startsWith('accepted-cancel-')
  const admissionRace = scenario.startsWith('entry-lease-')
  const latencyStress = scenario.startsWith('latency-stress-')
  const clockDelay = scenario === 'measured-clock-delay-reentry'
  const slippedExit = scenario === 'measured-slipped-exit-reentry'
  const partialEntryReentry = scenario === 'measured-partial-entry-reentry' || clockDelay || slippedExit
  const noTrade =
    scenario === 'no-trade' || scenario === 'no-trade-finalization' || scenario === 'no-trade-with-excluded-source'
  const measured =
    latencyStress ||
    scenario === 'measured-exit' ||
    scenario === 'measured-bootstrap-delay' ||
    partialEntryReentry ||
    scenario === 'measured-entry-expired' ||
    scenario === 'measured-zero-fill-reentry' ||
    scenario === 'measured-submit-expired-reentry'
  const sessionCloseLifecycle = ['fill', 'fallback', 'missing-benchmark'].includes(scenario)
  const restingDayLifecycle =
    measured || sessionCloseLifecycle || ['early-exit', 'partial-exit-reentry'].includes(scenario)
  const pureEtfBootstrap = scenario === 'pure-etf-sandbox-bootstrap'

  return {
    mode,
    scenario,
    protectionCaptureExpiry,
    protectionCaptureRace,
    useProtectionProof,
    protectionAdmissionRace,
    protectionTransmissionRace,
    protectionDenied,
    protectionProofScenario,
    ablation,
    momentum,
    untouchedExpiry,
    acceptedCancel,
    admissionRace,
    latencyStress,
    clockDelay,
    slippedExit,
    partialEntryReentry,
    noTrade,
    measured,
    sessionCloseLifecycle,
    restingDayLifecycle,
    pureEtfBootstrap,
  } as const
}

export type RuntimeScenarioFlags = ReturnType<typeof classifyRuntimeScenario>

export const registerRuntimeScenarios =
  (
    cases: typeof runtimeScenarios,
    run: (scenario: { scenario: RuntimeScenario }, postgresUrl: string) => Promise<void>,
    timeoutMs: number,
  ) =>
  (worker: 1 | 2) => {
    let template: PostgresTestTemplate | undefined
    if (baynTestPostgresUrl !== undefined && baynTestTigerBeetleAddress !== undefined) {
      const basePostgresUrl = baynTestPostgresUrl
      beforeAll(async () => {
        template = await prepareClonedPostgres(basePostgresUrl, async (templateUrl) => {
          await Effect.runPromise(
            Effect.scoped(
              postgresMigrations.pipe(
                Effect.provide(
                  PostgresClientLive({
                    operationTimeoutMs: 30_000,
                    postgres: { url: Redacted.make(templateUrl), tls: false, caPath: '/unused' },
                  }),
                ),
                Effect.provide(NodeServices.layer),
              ),
            ),
          )
        })
      }, 60_000)
      afterAll(async () => {
        await template?.dispose()
      }, 30_000)
    }
    return durableTest.each(
      (Object.keys(cases) as RuntimeScenario[])
        .filter((scenario) => cases[scenario] === worker)
        .map((scenario) => ({
          scenario,
          label: scenario.startsWith('approved-expiry-')
            ? 'PostgreSQL untouched intent recovery'
            : 'native Jev production cycle and durable accounting',
        })),
    )(
      '$label: $scenario',
      async (item) => {
        if (template === undefined) throw new Error('Missing replay test database template')
        const cloned = await template.clone()
        try {
          await run(item, cloned.url)
        } finally {
          await cloned.dispose()
        }
      },
      timeoutMs,
    )
  }
