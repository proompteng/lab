import { NodeServices } from '@effect/platform-node'
import { Clock, Effect } from 'effect'
import { TestClock } from 'effect/testing'

import { DecisionConstruction } from '../../decision-construction'
import { JevClient } from '../../jev/client'
import { constructExecutionDecision, constructObserveShadowDecision } from '../../shadow-decision'
import { runCoverageRuntimeScenario } from './coverage-scenarios.test-support'
import { runEarlyRuntimeScenario } from './early-scenarios.test-support'
import {
  runExitLifecycleScenario,
  runMeasuredEntryExpiredCheck,
  runZeroFillReentryScenario,
} from './exit-lifecycle-scenarios.test-support'
import { buildRuntimeScenarioFixture } from './fixture-setup.test-support'
import { makeRuntimeScenarioContext } from './harness.test-support'
import { runRecoveryRuntimeScenario } from './recovery-scenarios.test-support'
import { classifyRuntimeScenario, registerRuntimeScenarios, runtimeScenarios } from './scenarios.test-support'
import { assertSessionCloseFillOutcome, runSessionCloseFillScenario } from './session-close-scenario.test-support'

export const testReplayRuntime = registerRuntimeScenarios(
  runtimeScenarios,
  async ({ scenario: mode }, postgresUrl) => {
    const flags = classifyRuntimeScenario(mode)
    const prepared = buildRuntimeScenarioFixture(flags, postgresUrl)

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const ctx = yield* makeRuntimeScenarioContext(flags, prepared)
        const earlyOutcome = yield* runEarlyRuntimeScenario(ctx)
        if (earlyOutcome !== undefined) return earlyOutcome
        const coverageOutcome = yield* runCoverageRuntimeScenario(ctx)
        if (coverageOutcome !== undefined) return coverageOutcome
        const recoveryOutcome = yield* runRecoveryRuntimeScenario(ctx)
        if (recoveryOutcome !== undefined) return recoveryOutcome

        yield* ctx.advanceMarketTo((yield* Clock.currentTimeMillis) + 1)
        if (flags.scenario === 'measured-zero-fill-reentry') {
          return yield* runZeroFillReentryScenario(ctx)
        }
        for (let pass = 0; pass < 20; pass++) {
          const advanced = yield* ctx.runtime.advance
          if (advanced.observation.result === 'FAILURE' || (yield* ctx.broker.snapshot).fills.length > 0) break
          const nextMs = (yield* Clock.currentTimeMillis) + 1000
          yield* ctx.advanceMarketTo(nextMs)
        }
        const settledMs = (yield* Clock.currentTimeMillis) + 1
        yield* ctx.advanceMarketTo(settledMs)
        yield* ctx.runtime.reconcile
        if (flags.scenario === 'measured-entry-expired') {
          return yield* runMeasuredEntryExpiredCheck(ctx)
        }
        if (
          flags.scenario === 'early-exit' ||
          flags.scenario === 'partial-exit-reentry' ||
          flags.scenario === 'measured-exit' ||
          flags.partialEntryReentry
        ) {
          return yield* runExitLifecycleScenario(ctx)
        }
        return yield* runSessionCloseFillScenario(ctx)
      }).pipe(
        Effect.scoped,
        Effect.provideService(JevClient, prepared.jevClient),
        Effect.provide(prepared.stores),
        Effect.provideService(DecisionConstruction, {
          observe: constructObserveShadowDecision,
          execution: constructExecutionDecision,
        }),
        Effect.provide(TestClock.layer()),
        Effect.provide(NodeServices.layer),
        Effect.timeout('60 seconds'),
      ),
    )
    if (outcome._tag !== 'Fill') return
    assertSessionCloseFillOutcome(outcome)
  },
  90_000,
)
