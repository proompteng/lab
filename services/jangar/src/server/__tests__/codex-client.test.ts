import { Effect } from 'effect'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { construct } = vi.hoisted(() => ({ construct: vi.fn() }))
vi.mock('@proompteng/codex', () => ({
  CodexAppServerClient: class {
    constructor(options: unknown) {
      construct(options)
    }
    stop() {}
  },
}))

import { getCodexClient, resetCodexClient } from '~/server/codex-client'
import { resolveCodexClientConfig } from '~/server/runtime-tooling-config'

const defaultServers = {
  memories: { url: 'http://agents.agents.svc.cluster.local/mcp' },
  atlas: { url: 'http://127.0.0.1:8080/mcp' },
}

const flamingoEnv = {
  JANGAR_FLAMINGO_MODEL: 'qwen38-flash-next-flamingo',
  JANGAR_FLAMINGO_REASONING_EFFORT: 'xhigh',
  OPENAI_API_BASE_URL: 'http://flamingo.test/v1',
}

describe('Codex provider selection', () => {
  beforeEach(() => {
    for (const name of [
      'ALPACA_API_KEY',
      'ALPACA_SECRET_KEY',
      'ALPACA_MCP_SERVER_COMMAND',
      'AGENTS_MCP_URL',
      'AGENTS_SERVICE_BASE_URL',
      'JANGAR_ATLAS_MCP_URL',
      'JANGAR_MCP_URL',
      'UI_PORT',
      'PORT',
    ])
      vi.stubEnv(name, undefined)
  })

  afterEach(() => {
    resetCodexClient()
    construct.mockClear()
    vi.unstubAllEnvs()
  })

  it('routes the configured Flamingo model to its Responses provider without OpenAI credentials', async () => {
    for (const [name, value] of Object.entries(flamingoEnv)) vi.stubEnv(name, value)
    await Effect.runPromise(getCodexClient({ defaultModel: 'qwen38-flash-next-flamingo' }))
    expect(construct).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultModel: 'qwen38-flash-next-flamingo',
        defaultEffort: 'xhigh',
        cliConfigOverrides: expect.arrayContaining([
          'model_provider="flamingo"',
          'model_providers.flamingo.base_url="http://flamingo.test/v1"',
          'model_providers.flamingo.wire_api="responses"',
          'model_providers.flamingo.requires_openai_auth=false',
          'model_reasoning_effort="xhigh"',
          'features.apps=false',
        ]),
        threadConfig: expect.objectContaining({
          model_provider: 'flamingo',
          web_search: 'disabled',
          mcp_servers: defaultServers,
        }),
      }),
    )
    const options = construct.mock.calls[0]?.[0] as { threadConfig: { mcp_servers: Record<string, unknown> } }
    expect(options.threadConfig.mcp_servers).toStrictEqual(defaultServers)
  })

  it('routes an explicitly selected GPT-6.3 Astra request to OpenAI', async () => {
    for (const [name, value] of Object.entries(flamingoEnv)) vi.stubEnv(name, value)
    await Effect.runPromise(getCodexClient({ defaultModel: 'gpt-6.3-astra' }))
    const options = construct.mock.calls[0]?.[0] as {
      defaultModel: string
      defaultEffort?: string
      cliConfigOverrides: string[]
      threadConfig: { web_search: string; mcp_servers: Record<string, unknown> }
    }
    expect(options.defaultModel).toBe('gpt-6.3-astra')
    expect(options.threadConfig.web_search).toBe('live')
    expect(options.threadConfig.mcp_servers).toStrictEqual(defaultServers)
    expect(options.cliConfigOverrides).not.toContain('model_provider="flamingo"')
    expect(options.cliConfigOverrides).not.toContain('features.apps=false')
    expect(options.defaultEffort).toBeUndefined()
  })

  it('registers only the additional Alpaca server when credentials are present', async () => {
    vi.stubEnv('ALPACA_API_KEY', 'test-key')
    vi.stubEnv('ALPACA_SECRET_KEY', 'test-secret')
    await Effect.runPromise(getCodexClient({ defaultModel: 'gpt-6.3-astra' }))
    const options = construct.mock.calls[0]?.[0] as {
      threadConfig: { mcp_servers: Record<string, Record<string, unknown>> }
    }
    expect(options.threadConfig.mcp_servers).toEqual({
      ...defaultServers,
      alpaca: expect.objectContaining({ command: '/usr/local/bin/alpaca-mcp-server' }),
    })
  })

  it('rejects an incomplete Flamingo configuration before starting Codex', () => {
    expect(() => resolveCodexClientConfig({ JANGAR_FLAMINGO_MODEL: 'qwen38-flash-next-flamingo' })).toThrow(
      'OPENAI_API_BASE_URL',
    )
    expect(() => resolveCodexClientConfig({ ...flamingoEnv, JANGAR_FLAMINGO_REASONING_EFFORT: 'high' })).toThrow(
      'JANGAR_FLAMINGO_REASONING_EFFORT',
    )
  })
})
