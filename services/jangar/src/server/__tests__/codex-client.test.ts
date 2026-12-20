import { Effect } from 'effect'
import { afterEach, describe, expect, it, vi } from 'vitest'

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

const DEFAULT_OPENRESEARCH_MCP_URL = 'http://openresearch-library.openresearch.svc.cluster.local:8080/mcp'

const flamingoEnv = {
  JANGAR_FLAMINGO_MODEL: 'qwen38-flash-next-flamingo',
  JANGAR_FLAMINGO_REASONING_EFFORT: 'xhigh',
  OPENAI_API_BASE_URL: 'http://flamingo.test/v1',
}

describe('Codex provider selection', () => {
  afterEach(() => {
    resetCodexClient()
    construct.mockClear()
    vi.unstubAllEnvs()
  })

  it('defaults OpenResearch MCP URL while preserving existing MCP URLs', () => {
    expect(resolveCodexClientConfig({})).toMatchObject({
      agentsMcpUrl: 'http://agents.agents.svc.cluster.local/mcp',
      atlasMcpUrl: 'http://127.0.0.1:8080/mcp',
      openresearchMcpUrl: DEFAULT_OPENRESEARCH_MCP_URL,
    })
  })

  it('supports OPENRESEARCH_MCP_URL and JANGAR_OPENRESEARCH_MCP_URL overrides with precedence', () => {
    expect(
      resolveCodexClientConfig({
        JANGAR_OPENRESEARCH_MCP_URL: 'http://openresearch-alt.openresearch.svc.cluster.local:8080/mcp',
      }).openresearchMcpUrl,
    ).toBe('http://openresearch-alt.openresearch.svc.cluster.local:8080/mcp')

    expect(
      resolveCodexClientConfig({
        OPENRESEARCH_MCP_URL: 'http://openresearch-primary.openresearch.svc.cluster.local:8080/mcp',
        JANGAR_OPENRESEARCH_MCP_URL: 'http://openresearch-alt.openresearch.svc.cluster.local:8080/mcp',
      }).openresearchMcpUrl,
    ).toBe('http://openresearch-primary.openresearch.svc.cluster.local:8080/mcp')
  })

  it('rejects invalid OPENRESEARCH_MCP_URL values', () => {
    for (const invalidUrl of [
      'not-a-url',
      'ftp://openresearch-library.openresearch.svc.cluster.local:8080/mcp',
      'http://user:pass@openresearch-library.openresearch.svc.cluster.local:8080/mcp',
      'http://openresearch-library.openresearch.svc.cluster.local:8080/mcp?token=abc',
      'http://openresearch-library.openresearch.svc.cluster.local:8080/mcp#frag',
    ]) {
      expect(() => resolveCodexClientConfig({ OPENRESEARCH_MCP_URL: invalidUrl })).toThrow('OPENRESEARCH_MCP_URL')
    }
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
          mcp_servers: {
            memories: { url: 'http://agents.agents.svc.cluster.local/mcp' },
            atlas: { url: 'http://127.0.0.1:8080/mcp' },
            openresearch: { url: DEFAULT_OPENRESEARCH_MCP_URL },
          },
        }),
      }),
    )
    const options = construct.mock.calls[0]?.[0] as { threadConfig: { mcp_servers: { openresearch: object } } }
    expect(Object.keys(options.threadConfig.mcp_servers.openresearch)).toEqual(['url'])
  })

  it('routes an explicitly selected GPT-6.3 Astra request to OpenAI with OpenResearch MCP registered', async () => {
    for (const [name, value] of Object.entries(flamingoEnv)) vi.stubEnv(name, value)
    await Effect.runPromise(getCodexClient({ defaultModel: 'gpt-6.3-astra' }))
    const options = construct.mock.calls[0]?.[0] as {
      defaultModel: string
      defaultEffort?: string
      cliConfigOverrides: string[]
      threadConfig: { web_search: string; mcp_servers: Record<string, Record<string, unknown>> }
    }
    expect(options).toMatchObject({
      defaultModel: 'gpt-6.3-astra',
      threadConfig: {
        web_search: 'live',
        mcp_servers: {
          memories: { url: 'http://agents.agents.svc.cluster.local/mcp' },
          atlas: { url: 'http://127.0.0.1:8080/mcp' },
          openresearch: { url: DEFAULT_OPENRESEARCH_MCP_URL },
        },
      },
    })
    expect(Object.keys(options.threadConfig.mcp_servers.openresearch)).toEqual(['url'])
    expect(options.cliConfigOverrides).not.toContain('model_provider="flamingo"')
    expect(options.cliConfigOverrides).not.toContain('features.apps=false')
    expect(options.defaultEffort).toBeUndefined()
  })

  it('propagates OPENRESEARCH_MCP_URL override while preserving conditional alpaca registration', async () => {
    vi.stubEnv('OPENRESEARCH_MCP_URL', 'http://127.0.0.1:19090/mcp')
    vi.stubEnv('ALPACA_API_KEY', 'test-key')
    vi.stubEnv('ALPACA_SECRET_KEY', 'test-secret')
    await Effect.runPromise(getCodexClient({ defaultModel: 'gpt-6.3-astra' }))
    const options = construct.mock.calls[0]?.[0] as {
      threadConfig: { mcp_servers: Record<string, Record<string, unknown>> }
    }
    expect(options.threadConfig.mcp_servers.openresearch).toEqual({ url: 'http://127.0.0.1:19090/mcp' })
    expect(options.threadConfig.mcp_servers.memories).toEqual({ url: 'http://agents.agents.svc.cluster.local/mcp' })
    expect(options.threadConfig.mcp_servers.atlas).toEqual({ url: 'http://127.0.0.1:8080/mcp' })
    expect(options.threadConfig.mcp_servers.alpaca).toMatchObject({
      command: '/usr/local/bin/alpaca-mcp-server',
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
