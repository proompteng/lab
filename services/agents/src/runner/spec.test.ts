import { describe, expect, it } from 'vitest'

import {
  AGENT_RUNNER_SCHEMA_VERSION,
  buildTemplateContext,
  normalizeRunnerSpec,
  renderOutputArtifacts,
  renderTemplate,
  resolveAdapter,
  type AgentRunnerSpec,
} from './spec'

describe('agent-runner spec', () => {
  it('rejects malformed runner specs', () => {
    for (const spec of [null, [], { provider: 5 }, { provider: 'codex', adapter: { type: 'typo' } }]) {
      expect(() => normalizeRunnerSpec(spec)).toThrow('agent-runner spec')
    }
  })

  it('defaults Codex providers to the app-server adapter', () => {
    const adapter = resolveAdapter({ provider: 'codex-runner' })

    expect(adapter).toEqual({
      type: 'codex-app-server',
      codex: {},
    })
  })

  it('preserves legacy binary providers only through the explicit exec adapter', () => {
    const spec: AgentRunnerSpec = {
      provider: 'smoke-runner',
      adapter: {
        type: 'exec',
      },
      providerSpec: {
        binary: '/bin/sh',
        argsTemplate: ['-c', 'echo {{inputs.stage}}'],
      },
      inputs: {
        stage: 'verify',
      },
    }

    const adapter = resolveAdapter(spec)
    expect(adapter.type).toBe('exec')
    if (adapter.type !== 'exec') throw new Error('expected exec adapter')

    const args = adapter.provider.argsTemplate?.map((arg) => renderTemplate(arg, buildTemplateContext(spec)))
    expect(adapter.provider.binary).toBe('/bin/sh')
    expect(args).toEqual(['-c', 'echo verify'])
  })

  it('resolves the agy-cli adapter with normalized configuration', () => {
    const adapter = resolveAdapter({
      provider: 'google',
      adapter: {
        type: 'agy-cli',
        agy: {
          model: 'gemini-4-neon',
          effort: 'high',
          adcAuth: true,
          quotaProject: 'proompteng',
          location: 'global',
        },
      },
    })

    expect(adapter).toEqual({
      type: 'agy-cli',
      agy: {
        model: 'gemini-4-neon',
        effort: 'high',
        adcAuth: true,
        quotaProject: 'proompteng',
        location: 'global',
      },
    })
  })

  it('rejects a malformed agy-cli adapter config', () => {
    expect(() => normalizeRunnerSpec({ provider: 'google', adapter: { type: 'agy-cli', agy: [] } })).toThrow(
      'agent-runner spec adapter config must be an object',
    )
    for (const adcAuth of ['true', 'false', 1, 0, null]) {
      expect(() => normalizeRunnerSpec({ provider: 'google', adapter: { type: 'agy-cli', agy: { adcAuth } } })).toThrow(
        'agent-runner spec adapter.agy.adcAuth must be a boolean',
      )
    }
  })

  it('rejects providerSpec-only specs instead of silently falling back to exec', () => {
    expect(() =>
      resolveAdapter({
        provider: 'smoke-runner',
        providerSpec: {
          binary: '/bin/sh',
          argsTemplate: ['-c', 'echo smoke'],
        },
      }),
    ).toThrow('Missing agent-runner adapter for provider "smoke-runner"')
  })

  it('requires a supported schema version', () => {
    expect(() =>
      resolveAdapter({
        schemaVersion: 'agents.proompteng.ai/runner/v0',
        provider: 'codex',
      }),
    ).toThrow('Unsupported agent-runner schemaVersion')

    expect(resolveAdapter({ schemaVersion: AGENT_RUNNER_SCHEMA_VERSION, provider: 'codex' }).type).toBe(
      'codex-app-server',
    )
  })

  it('renders outputArtifact path, key, and url templates', () => {
    expect(
      renderOutputArtifacts(
        [
          {
            name: 'codex-artifact',
            path: '/workspace/{{ inputs.stage }}/artifact.json',
            key: 'codex-research/{{ inputs.run }}/artifact.json',
            url: 's3://{{ inputs.bucket }}/codex-research/{{ inputs.run }}/artifact.json',
          },
        ],
        buildTemplateContext({
          provider: 'codex',
          inputs: {
            stage: 'research',
            run: 'run-1',
            bucket: 'argo-workflows',
          },
        }),
      ),
    ).toEqual([
      {
        name: 'codex-artifact',
        path: '/workspace/research/artifact.json',
        key: 'codex-research/run-1/artifact.json',
        url: 's3://argo-workflows/codex-research/run-1/artifact.json',
      },
    ])
  })
})
