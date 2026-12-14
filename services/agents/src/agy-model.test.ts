import { describe, expect, it } from 'vitest'

import {
  AGY_ORCHESTRATOR_CARBON_MODEL,
  AGY_ORCHESTRATOR_NEON_MODEL,
  canonicalizeAgyModelIdentifier,
  DEFAULT_AGY_ADC_EFFORT,
  DEFAULT_AGY_ADC_MODEL,
  DEFAULT_AGY_CLI_EFFORT,
  DEFAULT_AGY_CLI_MODEL,
  isAgyOrchestratorModel,
  parseAgyOrchestratorStatus,
  parseAgyRoleModel,
  projectAgySwarmModelOverride,
  resolveAgyExecutionConfig,
  resolveAgyProviderAdapterConfig,
} from './agy-model'

describe('agy-model orchestrator and model resolution', () => {
  it('canonicalizes orchestrator and standalone slugs and display names', () => {
    expect(canonicalizeAgyModelIdentifier('Orchestrator (Neon)')).toBe(AGY_ORCHESTRATOR_NEON_MODEL)
    expect(canonicalizeAgyModelIdentifier('gemini-pro-orchestrator-neon')).toBe(AGY_ORCHESTRATOR_NEON_MODEL)
    expect(canonicalizeAgyModelIdentifier('Orchestrator (Carbon)')).toBe(AGY_ORCHESTRATOR_CARBON_MODEL)
    expect(canonicalizeAgyModelIdentifier('Gemini 4 Neon (XHigh)')).toBe('gemini-4-neon-xhigh')
    expect(canonicalizeAgyModelIdentifier('Gemini 4 Neon')).toBe('gemini-4-neon')
    expect(canonicalizeAgyModelIdentifier('custom-model')).toBe('custom-model')

    expect(isAgyOrchestratorModel('gemini-pro-orchestrator-neon')).toBe(true)
    expect(isAgyOrchestratorModel('Orchestrator (Neon)')).toBe(true)
    expect(isAgyOrchestratorModel('gemini-pro-orchestrator')).toBe(true)
    expect(isAgyOrchestratorModel('gemini-4-neon')).toBe(false)
  })

  it('normalizes planner and executor role values to AGY display names and rejects invalid roles', () => {
    expect(parseAgyRoleModel('gemini-4-neon-xhigh', 'planner')).toMatchObject({
      slug: 'gemini-4-neon-xhigh',
      displayName: 'Gemini 4 Neon (XHigh)',
      effort: 'xhigh',
    })
    expect(parseAgyRoleModel('Gemini 4 Hydrogen (Medium)', 'executor')).toMatchObject({
      slug: 'gemini-4-hydrogen-medium',
      displayName: 'Gemini 4 Hydrogen (Medium)',
      effort: 'medium',
    })
    expect(parseAgyRoleModel('gemini-4-neon', 'planner', 'xhigh').displayName).toBe('Gemini 4 Neon (XHigh)')
    expect(() => parseAgyRoleModel('gemini-4-hydrogen-high', 'planner')).toThrow(
      'not a supported AGY orchestrator planner',
    )
    expect(() => parseAgyRoleModel('gemini-4-carbon-high', 'executor')).toThrow(
      'not a supported AGY orchestrator executor',
    )
    expect(() => parseAgyRoleModel('gemini-4-carbon', 'planner', 'xhigh')).toThrow(
      'Effort "xhigh" is not supported for AGY planner model "gemini-4-carbon"',
    )
    expect(() => parseAgyRoleModel('bogus-model', 'planner')).toThrow('Unsupported AGY orchestrator planner')
  })

  it('resolves Orchestrator Neon XHigh via settings.orchestrator.planner display name without --effort', () => {
    const resolved = resolveAgyExecutionConfig({
      model: 'gemini-pro-orchestrator-neon',
      effort: 'xhigh',
      adcAuth: false,
    })
    expect(resolved).toEqual({
      model: 'gemini-pro-orchestrator-neon',
      effort: 'xhigh',
      cliEffort: undefined,
      isOrchestrator: true,
      orchestrator: {
        planner: 'Gemini 4 Neon (XHigh)',
      },
      settings: {
        orchestrator: {
          planner: 'Gemini 4 Neon (XHigh)',
        },
      },
    })
    expect(resolved.orchestrator).not.toHaveProperty('executor')
  })

  it('preserves explicit executor overrides and existing non-orchestrator settings', () => {
    const resolved = resolveAgyExecutionConfig({
      model: 'Orchestrator (Neon)',
      effort: 'xhigh',
      settings: {
        theme: 'dark',
        orchestrator: {
          planner: 'gemini-4-neon-xhigh',
          executor: 'gemini-4-hydrogen-medium',
        },
      },
      adcAuth: false,
    })
    expect(resolved).toEqual({
      model: 'gemini-pro-orchestrator-neon',
      effort: 'xhigh',
      cliEffort: undefined,
      isOrchestrator: true,
      orchestrator: {
        planner: 'Gemini 4 Neon (XHigh)',
        executor: 'Gemini 4 Hydrogen (Medium)',
      },
      settings: {
        theme: 'dark',
        orchestrator: {
          planner: 'Gemini 4 Neon (XHigh)',
          executor: 'Gemini 4 Hydrogen (Medium)',
        },
      },
    })
  })

  it('pins Carbon planner display name for gemini-pro-orchestrator in subscription mode', () => {
    const resolved = resolveAgyExecutionConfig({
      model: 'gemini-pro-orchestrator',
      adcAuth: false,
    })
    expect(resolved).toMatchObject({
      model: 'gemini-pro-orchestrator',
      effort: 'high',
      cliEffort: undefined,
      isOrchestrator: true,
      orchestrator: {
        planner: 'Gemini 4 Carbon (High)',
      },
    })
  })

  it('rejects conflicting planner/effort and unsupported effort instead of silently downgrading', () => {
    expect(() =>
      resolveAgyExecutionConfig({
        model: 'gemini-pro-orchestrator-neon',
        effort: 'max',
      }),
    ).toThrow('Effort "max" is not supported')

    expect(() =>
      resolveAgyExecutionConfig({
        model: 'gemini-pro-orchestrator-neon',
        effort: 'high',
        settings: { orchestrator: { planner: 'Gemini 4 Neon (XHigh)' } },
      }),
    ).toThrow('conflicts with effort "high"')

    expect(() =>
      resolveAgyExecutionConfig({
        model: 'gemini-4-neon-xhigh',
        effort: 'medium',
      }),
    ).toThrow('conflicts with effort "medium"')
  })

  it('keeps standalone models on --effort and omits redundant --effort on suffixed variants', () => {
    expect(
      resolveAgyExecutionConfig({
        model: 'gemini-4-neon',
        effort: 'xhigh',
      }),
    ).toEqual({
      model: 'gemini-4-neon',
      effort: 'xhigh',
      cliEffort: 'xhigh',
      isOrchestrator: false,
      settings: undefined,
    })

    expect(
      resolveAgyExecutionConfig({
        model: 'gemini-4-neon-xhigh',
        effort: 'xhigh',
      }),
    ).toEqual({
      model: 'gemini-4-neon-xhigh',
      effort: 'xhigh',
      cliEffort: undefined,
      isOrchestrator: false,
      settings: undefined,
    })
  })

  it('merges provider defaults and explicit AgentRun parameters cleanly across default, effort, executor, Carbon, and standalone overrides', () => {
    // Subscription default (no model/effort on provider) -> Orchestrator Neon XHigh
    expect(resolveAgyProviderAdapterConfig({ adcAuth: false })).toMatchObject({
      model: DEFAULT_AGY_CLI_MODEL,
      effort: DEFAULT_AGY_CLI_EFFORT,
      cliEffort: undefined,
      orchestrator: { planner: 'Gemini 4 Neon (XHigh)' },
    })

    // ADC default stays unchanged (standalone gemini-4-neon high)
    expect(resolveAgyProviderAdapterConfig({ adcAuth: true })).toMatchObject({
      model: DEFAULT_AGY_ADC_MODEL,
      effort: DEFAULT_AGY_ADC_EFFORT,
      cliEffort: 'high',
      isOrchestrator: false,
    })

    // Explicit effort override updates Neon planner effort
    expect(
      resolveAgyProviderAdapterConfig({
        providerModel: 'gemini-pro-orchestrator-neon',
        providerEffort: 'xhigh',
        parameters: { effort: 'medium' },
      }),
    ).toMatchObject({
      model: 'gemini-pro-orchestrator-neon',
      effort: 'medium',
      orchestrator: { planner: 'Gemini 4 Neon (Medium)' },
    })

    // Explicit executor override preserves Neon XHigh planner
    expect(
      resolveAgyProviderAdapterConfig({
        providerModel: 'gemini-pro-orchestrator-neon',
        providerEffort: 'xhigh',
        parameters: { orchestratorExecutor: 'gemini-4-neon-low' },
      }),
    ).toMatchObject({
      model: 'gemini-pro-orchestrator-neon',
      effort: 'xhigh',
      orchestrator: {
        planner: 'Gemini 4 Neon (XHigh)',
        executor: 'Gemini 4 Neon (Low)',
      },
    })

    // Switching to Carbon Orchestrator drops incompatible inherited Neon xhigh -> Carbon High
    expect(
      resolveAgyProviderAdapterConfig({
        providerModel: 'gemini-pro-orchestrator-neon',
        providerEffort: 'xhigh',
        providerSettings: { orchestrator: { planner: 'Gemini 4 Neon (XHigh)' }, theme: 'dark' },
        parameters: { model: 'gemini-pro-orchestrator' },
      }),
    ).toMatchObject({
      model: 'gemini-pro-orchestrator',
      effort: 'high',
      orchestrator: { planner: 'Gemini 4 Carbon (High)' },
      settings: { theme: 'dark', orchestrator: { planner: 'Gemini 4 Carbon (High)' } },
    })

    // Switching to Carbon Orchestrator WITH explicit xhigh fails fast
    expect(() =>
      resolveAgyProviderAdapterConfig({
        providerModel: 'gemini-pro-orchestrator-neon',
        providerEffort: 'xhigh',
        parameters: { model: 'gemini-pro-orchestrator', effort: 'xhigh' },
      }),
    ).toThrow('Effort "xhigh" is not supported')

    // Switching to standalone model strips inherited orchestrator settings
    expect(
      resolveAgyProviderAdapterConfig({
        providerModel: 'gemini-pro-orchestrator-neon',
        providerEffort: 'xhigh',
        providerSettings: { orchestrator: { planner: 'Gemini 4 Neon (XHigh)' }, theme: 'dark' },
        parameters: { model: 'gemini-4-neon' },
      }),
    ).toEqual({
      model: 'gemini-4-neon',
      effort: 'xhigh',
      cliEffort: 'xhigh',
      isOrchestrator: false,
      settings: { theme: 'dark' },
    })

    // Switching to standalone Carbon drops incompatible Neon xhigh
    expect(
      resolveAgyProviderAdapterConfig({
        providerModel: 'gemini-pro-orchestrator-neon',
        providerEffort: 'xhigh',
        parameters: { model: 'gemini-4-carbon' },
      }),
    ).toEqual({
      model: 'gemini-4-carbon',
      effort: undefined,
      cliEffort: undefined,
      isOrchestrator: false,
      settings: undefined,
    })

    // Rejects orchestrator parameters on standalone model
    expect(() =>
      resolveAgyProviderAdapterConfig({
        providerModel: 'gemini-pro-orchestrator-neon',
        providerEffort: 'xhigh',
        parameters: { model: 'gemini-4-neon', orchestratorExecutor: 'gemini-4-hydrogen-medium' },
      }),
    ).toThrow('require an Orchestrator model')
  })

  it('cleans incompatible inherited settings when Swarm overrides AGY model', () => {
    const base = {
      model: 'gemini-pro-orchestrator-neon',
      effort: 'xhigh',
      settings: { theme: 'dark', orchestrator: { planner: 'Gemini 4 Neon (XHigh)' } },
    }
    expect(projectAgySwarmModelOverride(base, 'gemini-pro-orchestrator-neon')).toEqual(base)
    expect(projectAgySwarmModelOverride(base, 'gemini-4-carbon')).toEqual({
      model: 'gemini-4-carbon',
      settings: { theme: 'dark' },
    })
    expect(projectAgySwarmModelOverride(base, 'gemini-4-neon-medium')).toEqual({
      model: 'gemini-4-neon-medium',
      effort: 'medium',
      settings: { theme: 'dark' },
    })
    expect(projectAgySwarmModelOverride(base, 'gemini-pro-orchestrator')).toEqual({
      model: 'gemini-pro-orchestrator',
      settings: { theme: 'dark' },
    })
  })

  it('parses orchestrator status payloads cleanly', () => {
    expect(
      parseAgyOrchestratorStatus({
        planner: 'Gemini 4 Neon (XHigh)',
        observedPlanner: 'gemini-4-neon-xhigh',
        observedExecutor: 'gemini-4-hydrogen-high',
        handoffObserved: true,
      }),
    ).toEqual({
      planner: 'Gemini 4 Neon (XHigh)',
      observedPlanner: 'gemini-4-neon-xhigh',
      observedExecutor: 'gemini-4-hydrogen-high',
      handoffObserved: true,
    })
    expect(parseAgyOrchestratorStatus({})).toBeUndefined()
    expect(parseAgyOrchestratorStatus('bad')).toBeUndefined()
  })
})
