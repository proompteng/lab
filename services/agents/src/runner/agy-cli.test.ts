import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import type { RunnerTelemetry } from '../runner-telemetry'
import type { AgentRunSteeringDirective, SteeringInput } from '../steering/schema'
import {
  buildAgyArgs,
  composeAgyPrompt,
  DEFAULT_AGY_BINARY_PATH,
  DEFAULT_AGY_QUOTA_RESET_BUFFER_MS,
  isAgySubscriptionQuotaError,
  isValidAgyConversationId,
  MAX_AGY_QUOTA_RESET_MS,
  parseAgyRunCommandExitCode,
  parseAgySubscriptionQuotaReset,
  resolveAgyBinaryPath,
  runAgyCliAdapter,
  stageAgyCredentials,
} from './agy-cli'
import type { SteeringTransport } from './steering'

const envKeys = [
  'AGENT_RUN_UID',
  'AGENT_RUN_NAMESPACE',
  'AGENT_RUN_POD_NAME',
  'AGENTS_AGY_BINARY',
  'AGENTS_COMMAND_HISTORY',
  'AGY_ADC_AUTH',
  'AGY_BINARY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_APPLICATION_CREDENTIALS_JSON',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'CODEX_SYSTEM_PROMPT_PATH',
  'CODEX_SYSTEM_PROMPT_EXPECTED_HASH',
  'CODEX_SYSTEM_PROMPT_REQUIRED',
]
const originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]))

describe('agy-cli runner adapter', () => {
  beforeEach(() => {
    for (const key of envKeys) delete process.env[key]
  })

  afterEach(() => {
    for (const key of envKeys) {
      const value = originalEnv[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  it('resolves binary path and CLI flags', () => {
    expect(resolveAgyBinaryPath({}, {})).toBe(DEFAULT_AGY_BINARY_PATH)
    expect(resolveAgyBinaryPath({}, { AGENTS_AGY_BINARY: '/custom/agy' })).toBe('/custom/agy')
    expect(resolveAgyBinaryPath({ binaryPath: '/adapter/agy' }, { AGENTS_AGY_BINARY: '/custom/agy' })).toBe(
      '/adapter/agy',
    )

    expect(
      buildAgyArgs({
        model: 'gemini-4-neon',
        effort: 'xhigh',
        printTimeout: '15m',
        disableSlashCommands: true,
        settings: { theme: 'dark' },
      }),
    ).toEqual([
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--model',
      'gemini-4-neon',
      '--effort',
      'xhigh',
      '--print-timeout',
      '15m',
      '--dangerously-skip-permissions',
      '--disable-slash-commands',
      '--settings',
      '{"theme":"dark"}',
    ])

    expect(() => buildAgyArgs({ settings: { modelProvider: 'gemini' } })).toThrow(
      'agy-cli adapter.settings cannot configure paid model authentication in subscription mode',
    )
    expect(() =>
      buildAgyArgs({ adcAuth: false, settings: '{"gateway":{"url":"https://gw.example.test","apiKey":"fake"}}' }),
    ).toThrow('agy-cli adapter.settings cannot configure paid model authentication in subscription mode')
    expect(() => buildAgyArgs({ adcAuth: false, settings: '{malformed-json' })).toThrow(
      'agy-cli adapter.settings must be valid JSON or an existing settings file in subscription mode',
    )

    expect(composeAgyPrompt('ship fix', 'follow rules')).toBe(
      '<system_instructions>\nfollow rules\n</system_instructions>\n\n<task>\nship fix\n</task>',
    )
  })

  it('stages ADC credentials only on explicit adcAuth: true and removes temp file on cleanup', async () => {
    const validCredsEnv = {
      GOOGLE_APPLICATION_CREDENTIALS_JSON: JSON.stringify({
        type: 'service_account',
        project_id: 'proompteng',
        client_email: 'agents-gemini-neon@proompteng.iam.gserviceaccount.com',
      }),
    }
    expect(await stageAgyCredentials({}, validCredsEnv)).toBeNull()
    expect(await stageAgyCredentials({ adcAuth: false }, validCredsEnv)).toBeNull()
    expect(
      await stageAgyCredentials(
        { adcAuth: false },
        { GOOGLE_APPLICATION_CREDENTIALS_JSON: 'not-valid-secret-payload' },
      ),
    ).toBeNull()

    const staged = await stageAgyCredentials({ adcAuth: true }, validCredsEnv)
    expect(staged).not.toBeNull()
    expect(staged?.projectId).toBe('proompteng')
    expect(existsSync(staged!.path)).toBe(true)
    await staged!.cleanup()
    expect(existsSync(staged!.path)).toBe(false)
  })

  it('rejects invalid or missing ADC credentials on explicit adcAuth: true without echoing secret contents', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agents-agy-bad-adc-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const malformedFilePath = join(dir, 'malformed-adc.json')
    await writeFile(malformedFilePath, 'not-valid-file-secret-payload', 'utf8')

    await expect(
      stageAgyCredentials({ adcAuth: true }, { GOOGLE_APPLICATION_CREDENTIALS_JSON: 'not-valid-secret-payload' }),
    ).rejects.toThrow('GOOGLE_APPLICATION_CREDENTIALS_JSON does not contain valid JSON')
    await expect(
      stageAgyCredentials({ adcAuth: true }, { GOOGLE_APPLICATION_CREDENTIALS_JSON: 'not-valid-secret-payload' }),
    ).rejects.not.toThrow('not-valid-secret-payload')

    await expect(stageAgyCredentials({ adcAuth: true }, { GOOGLE_APPLICATION_CREDENTIALS_JSON: '[]' })).rejects.toThrow(
      'GOOGLE_APPLICATION_CREDENTIALS_JSON must contain a JSON object',
    )
    await expect(stageAgyCredentials({ adcAuth: true }, {})).rejects.toThrow(
      'agy-cli adapter with adcAuth: true requires GOOGLE_APPLICATION_CREDENTIALS or GOOGLE_APPLICATION_CREDENTIALS_JSON',
    )
    await expect(
      stageAgyCredentials({ adcAuth: true }, { GOOGLE_APPLICATION_CREDENTIALS: join(dir, 'missing.json') }),
    ).rejects.toThrow('GOOGLE_APPLICATION_CREDENTIALS does not point to an existing file')
    await expect(
      stageAgyCredentials({ adcAuth: true }, { GOOGLE_APPLICATION_CREDENTIALS: malformedFilePath }),
    ).rejects.toThrow('GOOGLE_APPLICATION_CREDENTIALS does not contain valid JSON')
    await expect(
      stageAgyCredentials({ adcAuth: true }, { GOOGLE_APPLICATION_CREDENTIALS: malformedFilePath }),
    ).rejects.not.toThrow('not-valid-file-secret-payload')
  })

  it('streams agy NDJSON events, stages explicit adcAuth: true env, writes result/status/artifacts, and cleans up creds', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agents-agy-runner-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const homeDir = join(dir, 'home')
    const workspaceDir = join(dir, 'workspace')
    const runPath = join(dir, 'run.json')
    const resultPath = join(dir, 'result.json')
    const statusPath = join(dir, 'status.json')
    const logPath = join(dir, 'runner.log')
    const envDumpPath = join(dir, 'seen-env.json')
    const fakeAgyPath = join(dir, 'fake-agy')

    await writeFile(runPath, JSON.stringify({ implementation: { text: 'Reply with OK' } }))
    await writeFile(
      fakeAgyPath,
      `#!/usr/bin/env bun
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
const stdinText = readFileSync(0, 'utf8')
writeFileSync(${JSON.stringify(envDumpPath)}, JSON.stringify({
  argv: process.argv.slice(2),
  stdinLine: stdinText.trim(),
  adcAuth: process.env.AGY_ADC_AUTH,
  credsPath: process.env.GOOGLE_APPLICATION_CREDENTIALS,
  credsExists: Boolean(process.env.GOOGLE_APPLICATION_CREDENTIALS && existsSync(process.env.GOOGLE_APPLICATION_CREDENTIALS)),
  rawCredsLeaked: Boolean(process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON),
  quotaProject: process.env.GOOGLE_CLOUD_QUOTA_PROJECT,
  location: process.env.GOOGLE_CLOUD_LOCATION,
  geminiApiKey: process.env.GEMINI_API_KEY,
  googleApiKey: process.env.GOOGLE_API_KEY,
  autoUpdateDisabled: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
  gitAskpass: process.env.GIT_ASKPASS,
  gitAskpassExists: Boolean(process.env.GIT_ASKPASS && existsSync(process.env.GIT_ASKPASS)),
  gitAskpassToken: process.env.GIT_ASKPASS_TOKEN,
  gitAskpassUsername: process.env.GIT_ASKPASS_USERNAME,
  gitTerminalPrompt: process.env.GIT_TERMINAL_PROMPT,
  ghToken: process.env.GH_TOKEN,
}))
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-neon-1', init: { cwd: process.cwd(), tools: ['run_command'], permission_mode: 'always-proceed', model: 'gemini-4-neon' } }))
console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-neon-1', step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'echo ok' } } } }))
console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-neon-1', step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'run_command', duration_seconds: 0.12, tool_info: { name: 'run_command', parameters: { CommandLine: 'echo ok' }, output: 'ok\\n' } } }))
console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-neon-1', step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 'OK from Gemini 4 Neon\\n', usage: { input_tokens: 120, output_tokens: 15, thinking_tokens: 5, cache_read_tokens: 40, total_tokens: 135 } } }))
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-neon-1', status: 'SUCCESS', response: 'OK from Gemini 4 Neon\\n', duration_seconds: 1.5, num_turns: 1, usage: { input_tokens: 120, output_tokens: 15, thinking_tokens: 5, cache_read_tokens: 40, total_tokens: 135 } } }))
`,
      'utf8',
    )
    await chmod(fakeAgyPath, 0o755)

    const uploadArtifacts = vi.fn(async (artifacts) =>
      artifacts.map((artifact: { name: string; key?: string }) => ({
        ...artifact,
        url: `s3://agents-artifacts/${artifact.key ?? artifact.name}`,
      })),
    )

    const exitCode = await runAgyCliAdapter(
      {
        provider: 'google',
        payloads: { eventFilePath: runPath },
        artifacts: { resultPath, statusPath, logPath },
        providerSpec: {
          outputArtifacts: [
            { name: 'runner-result', path: resultPath, key: 'runs/neon/result.json' },
            { name: 'runner-log', path: logPath },
          ],
        },
      },
      {
        binaryPath: fakeAgyPath,
        cwd: workspaceDir,
        model: 'gemini-4-neon',
        effort: 'high',
        prompt: 'Reply with OK',
        adcAuth: true,
        quotaProject: 'proompteng',
        location: 'global',
      },
      {
        uploadArtifacts,
        env: {
          ...process.env,
          HOME: homeDir,
          GITHUB_TOKEN: 'ghp_test_token_123',
          GH_TOKEN: undefined,
          GIT_ASKPASS: undefined,
          GIT_ASKPASS_TOKEN: undefined,
          GIT_ASKPASS_USERNAME: undefined,
          GIT_TERMINAL_PROMPT: undefined,
          GEMINI_API_KEY: 'fake-gemini-key-should-not-leak',
          GOOGLE_API_KEY: 'fake-google-key-should-not-leak',
          GOOGLE_APPLICATION_CREDENTIALS_JSON: JSON.stringify({
            type: 'service_account',
            project_id: 'proompteng',
          }),
        },
      },
    )

    expect(exitCode).toBe(0)
    const seenEnv = JSON.parse(await readFile(envDumpPath, 'utf8'))
    expect(seenEnv).toMatchObject({
      adcAuth: 'true',
      credsExists: true,
      rawCredsLeaked: false,
      quotaProject: 'proompteng',
      location: 'global',
      autoUpdateDisabled: 'true',
      gitAskpassExists: true,
      gitAskpassToken: 'ghp_test_token_123',
      gitAskpassUsername: 'x-access-token',
      gitTerminalPrompt: '0',
      ghToken: 'ghp_test_token_123',
    })
    expect(seenEnv.geminiApiKey).toBeUndefined()
    expect(seenEnv.googleApiKey).toBeUndefined()
    expect(seenEnv.argv).not.toContain('-p')
    expect(JSON.parse(seenEnv.stdinLine)).toEqual({
      event: 'user',
      message: { content: 'Reply with OK' },
    })
    expect(existsSync(seenEnv.credsPath)).toBe(false)

    const result = JSON.parse(await readFile(resultPath, 'utf8'))
    expect(result).toEqual({
      schemaVersion: 'agents.proompteng.ai/result/v1',
      threadId: 'conv-neon-1',
      responseText: 'OK from Gemini 4 Neon\n',
      responseTruncated: false,
      trajectory: expect.objectContaining({
        stuckReason: null,
        commandTotal: 1,
        toolStats: [{ tool: 'run_command', calls: 1, errors: 0, maxDurationMs: 120, lastErrorCode: null }],
      }),
    })

    const status = JSON.parse(await readFile(statusPath, 'utf8'))
    expect(status).toMatchObject({
      provider: 'google',
      adapter: 'agy-cli',
      status: 'succeeded',
      exitCode: 0,
      threadId: 'conv-neon-1',
      model: 'gemini-4-neon',
      effort: 'high',
      result: { text: 'OK from Gemini 4 Neon\n', truncated: false },
      telemetry: {
        state: 'finished',
        threadId: 'conv-neon-1',
        trajectory: result.trajectory,
        usage: {
          inputTokens: 120,
          cachedInputTokens: 40,
          cacheWriteInputTokens: 0,
          outputTokens: 15,
          reasoningOutputTokens: 5,
          totalTokens: 135,
        },
      },
    })
    expect(uploadArtifacts).toHaveBeenCalledTimes(2)
  })

  it('marks run failed and writes error status when agy emits ERROR result', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agents-agy-error-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const runPath = join(dir, 'run.json')
    const statusPath = join(dir, 'status.json')
    const logPath = join(dir, 'runner.log')
    const fakeAgyPath = join(dir, 'fake-agy-fail')

    await writeFile(runPath, JSON.stringify({ implementation: { text: 'Fail test' } }))
    await writeFile(
      fakeAgyPath,
      `#!/usr/bin/env bun
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-err', status: 'ERROR', response: '', error: 'permission denied on aiplatform' } }))
process.exit(1)
`,
      'utf8',
    )
    await chmod(fakeAgyPath, 0o755)

    await expect(
      runAgyCliAdapter(
        {
          provider: 'google',
          payloads: { eventFilePath: runPath },
          artifacts: { statusPath, logPath },
        },
        { binaryPath: fakeAgyPath, model: 'gemini-4-neon', prompt: 'Fail test' },
        { uploadArtifacts: async (artifacts) => artifacts, env: { ...process.env, HOME: join(dir, 'home') } },
      ),
    ).rejects.toThrow('permission denied on aiplatform')

    const status = JSON.parse(await readFile(statusPath, 'utf8'))
    expect(status).toMatchObject({
      adapter: 'agy-cli',
      status: 'failed',
      exitCode: 1,
      error: 'permission denied on aiplatform',
    })
  })

  it('streams prompts larger than MAX_ARG_STRLEN over stdin and decodes split multibyte UTF-8 chunks cleanly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agents-agy-utf8-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const runPath = join(dir, 'run.json')
    const resultPath = join(dir, 'result.json')
    const statusPath = join(dir, 'status.json')
    const logPath = join(dir, 'runner.log')
    const fakeAgyPath = join(dir, 'fake-agy-utf8')
    const largePrompt = 'x'.repeat(150_000)

    await writeFile(runPath, JSON.stringify({ implementation: { text: largePrompt } }))
    await writeFile(
      fakeAgyPath,
      `#!/usr/bin/env bun
import { readFileSync } from 'node:fs'
const input = JSON.parse(readFileSync(0, 'utf8').trim())
const promptLen = input?.message?.content?.length ?? 0
const line = Buffer.from(
  JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: 'conv-utf8',
      step_index: 1,
      state: 'DONE',
      step_type: 'agent_response',
      text_delta: 'price €42 🚀 len=' + promptLen,
    },
  }) + '\\n',
  'utf8',
)
// Split directly inside the 3-byte UTF-8 sequence for '€' (0xe2 0x82 0xac).
const euroIndex = line.indexOf(Buffer.from([0xe2, 0x82, 0xac]))
process.stdout.write(line.subarray(0, euroIndex + 1))
await new Promise((resolve) => setTimeout(resolve, 15))
process.stdout.write(line.subarray(euroIndex + 1))
process.stdout.write(
  JSON.stringify({
    event: 'result',
    result: { conversation_id: 'conv-utf8', status: 'SUCCESS', response: 'price €42 🚀 len=' + promptLen },
  }) + '\\n',
)
`,
      'utf8',
    )
    await chmod(fakeAgyPath, 0o755)

    const exitCode = await runAgyCliAdapter(
      {
        provider: 'google',
        payloads: { eventFilePath: runPath },
        artifacts: { resultPath, statusPath, logPath },
      },
      { binaryPath: fakeAgyPath, model: 'gemini-4-neon' },
      { uploadArtifacts: async (artifacts) => artifacts, env: { ...process.env, HOME: join(dir, 'home') } },
    )

    expect(exitCode).toBe(0)
    const result = JSON.parse(await readFile(resultPath, 'utf8'))
    expect(result.responseText).toBe('price €42 🚀 len=150000')
  })

  it('escalates from SIGTERM to SIGKILL when a cancelled child ignores SIGTERM', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agents-agy-sigkill-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const runPath = join(dir, 'run.json')
    const statusPath = join(dir, 'status.json')
    const logPath = join(dir, 'runner.log')
    const readyPath = join(dir, 'ready')
    const fakeAgyPath = join(dir, 'fake-agy-ignore-sigterm')

    await writeFile(runPath, JSON.stringify({ implementation: { text: 'Ignore SIGTERM' } }))
    await writeFile(
      fakeAgyPath,
      `#!/bin/sh
trap '' TERM
printf '%s\\n' '{"event":"init","conversation_id":"conv-hang"}'
: > ${JSON.stringify(readyPath)}
while :; do
  sleep 1
done
`,
      'utf8',
    )
    await chmod(fakeAgyPath, 0o755)

    const abortController = new AbortController()
    const runPromise = runAgyCliAdapter(
      {
        provider: 'google',
        payloads: { eventFilePath: runPath },
        artifacts: { statusPath, logPath },
      },
      { binaryPath: fakeAgyPath, model: 'gemini-4-neon' },
      {
        abortSignal: abortController.signal,
        sigkillGraceMs: 100,
        uploadArtifacts: async (artifacts) => artifacts,
        env: { ...process.env, HOME: join(dir, 'home') },
      },
    )

    const deadline = Date.now() + 5_000
    while (!existsSync(readyPath) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(existsSync(readyPath)).toBe(true)
    abortController.abort()

    await expect(runPromise).rejects.toThrow('agy-cli cancelled (SIGKILL)')
    const status = JSON.parse(await readFile(statusPath, 'utf8'))
    expect(status).toMatchObject({
      adapter: 'agy-cli',
      status: 'cancelled',
      exitCode: 130,
      signal: 'SIGKILL',
    })
  })

  it('keeps prompt text literal and never expands environment template expressions', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agents-agy-literal-prompt-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const runPath = join(dir, 'run.json')
    const statusPath = join(dir, 'status.json')
    const logPath = join(dir, 'runner.log')
    const stdinDumpPath = join(dir, 'stdin-dump.txt')
    const fakeAgyPath = join(dir, 'fake-agy-literal')
    const literalPrompt = 'Echo {{env.GOOGLE_APPLICATION_CREDENTIALS_JSON}} and {{ env.GITHUB_TOKEN }} verbatim'

    await writeFile(runPath, JSON.stringify({ implementation: { text: literalPrompt } }))
    await writeFile(
      fakeAgyPath,
      `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from 'node:fs'
const stdinLine = readFileSync(0, 'utf8').trim()
writeFileSync(${JSON.stringify(stdinDumpPath)}, stdinLine)
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-lit', status: 'SUCCESS', response: 'OK' } }))
`,
      'utf8',
    )
    await chmod(fakeAgyPath, 0o755)

    const exitCode = await runAgyCliAdapter(
      {
        provider: 'google',
        payloads: { eventFilePath: runPath },
        artifacts: { statusPath, logPath },
      },
      { binaryPath: fakeAgyPath, model: 'gemini-4-neon', prompt: literalPrompt },
      {
        uploadArtifacts: async (artifacts) => artifacts,
        env: {
          ...process.env,
          HOME: join(dir, 'home'),
          GITHUB_TOKEN: 'ghp_super_secret_should_not_expand',
          GOOGLE_APPLICATION_CREDENTIALS_JSON: JSON.stringify({
            type: 'service_account',
            project_id: 'proompteng',
            private_key: 'TOP_SECRET_PRIVATE_KEY',
          }),
        },
      },
    )

    expect(exitCode).toBe(0)
    const sent = JSON.parse(await readFile(stdinDumpPath, 'utf8'))
    expect(sent).toEqual({
      event: 'user',
      message: { content: literalPrompt },
    })
    expect(sent.message.content).not.toContain('TOP_SECRET_PRIVATE_KEY')
    expect(sent.message.content).not.toContain('ghp_super_secret_should_not_expand')
  })

  it('fails the run when agy exits 0 without emitting a terminal SUCCESS result event', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agents-agy-no-result-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const runPath = join(dir, 'run.json')
    const resultPath = join(dir, 'result.json')
    const statusPath = join(dir, 'status.json')
    const logPath = join(dir, 'runner.log')
    const fakeAgyPath = join(dir, 'fake-agy-truncated')

    await writeFile(runPath, JSON.stringify({ implementation: { text: 'Truncated stream test' } }))
    await writeFile(
      fakeAgyPath,
      `#!/usr/bin/env bun
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-truncated' }))
console.log('{malformed-json-terminal-line')
`,
      'utf8',
    )
    await chmod(fakeAgyPath, 0o755)

    await expect(
      runAgyCliAdapter(
        {
          provider: 'google',
          payloads: { eventFilePath: runPath },
          artifacts: { resultPath, statusPath, logPath },
        },
        { binaryPath: fakeAgyPath, model: 'gemini-4-neon', prompt: 'Truncated stream test' },
        { uploadArtifacts: async (artifacts) => artifacts, env: { ...process.env, HOME: join(dir, 'home') } },
      ),
    ).rejects.toThrow('agy-cli exited without emitting a terminal result event')

    expect(existsSync(resultPath)).toBe(false)
    const status = JSON.parse(await readFile(statusPath, 'utf8'))
    expect(status).toMatchObject({
      adapter: 'agy-cli',
      status: 'failed',
      exitCode: 1,
      error: 'agy-cli exited without emitting a terminal result event',
    })
  })

  it.each([
    { label: 'explicit adcAuth: false', adapterAuth: { adcAuth: false as const, location: 'global' } },
    { label: 'omitted adcAuth (missing bool)', adapterAuth: {} },
  ])(
    'strips all inherited paid Google model env vars and preserves OAuth seed and VCS in subscription mode ($label)',
    async ({ adapterAuth }) => {
      const dir = await mkdtemp(join(tmpdir(), 'agents-agy-subscription-'))
      onTestFinished(() => rm(dir, { recursive: true, force: true }))
      const homeDir = join(dir, 'home')
      const oauthDir = join(homeDir, '.gemini', 'antigravity-cli')
      const oauthSeedPath = join(oauthDir, 'antigravity-oauth-token')
      const inheritedCredsPath = join(dir, 'inherited-adc.json')
      const runPath = join(dir, 'run.json')
      const statusPath = join(dir, 'status.json')
      const logPath = join(dir, 'runner.log')
      const envDumpPath = join(dir, 'child-env.json')
      const fakeAgyPath = join(dir, 'fake-agy-subscription')

      const oauthSeedPayload = JSON.stringify({ token: { refresh_token: 'fake-personal-oauth-seed' } })
      await mkdir(oauthDir, { recursive: true })
      await writeFile(oauthSeedPath, oauthSeedPayload, { mode: 0o600 })
      await writeFile(
        inheritedCredsPath,
        JSON.stringify({ type: 'service_account', project_id: 'inherited-paid-project' }),
        { mode: 0o600 },
      )
      await writeFile(runPath, JSON.stringify({ implementation: { text: 'Subscription isolation test' } }))
      await writeFile(
        fakeAgyPath,
        `#!/usr/bin/env bun
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const oauthPath = join(process.env.HOME ?? '', '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
writeFileSync(${JSON.stringify(envDumpPath)}, JSON.stringify({
  env: process.env,
  oauthSeedExists: existsSync(oauthPath),
  oauthSeedContent: existsSync(oauthPath) ? readFileSync(oauthPath, 'utf8') : null,
  gitAskpassExists: Boolean(process.env.GIT_ASKPASS && existsSync(process.env.GIT_ASKPASS)),
}))
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-sub', status: 'SUCCESS', response: 'OK' } }))
`,
        'utf8',
      )
      await chmod(fakeAgyPath, 0o755)

      const paidEnv: Record<string, string> = {
        AGY_ADC_AUTH: 'true',
        AGY_ACP_ENABLE_GATEWAY_AUTH: 'true',
        AGY_BUSINESS_PAYGO_TIER: '1',
        AGY_CDE_ENTERPRISE_AUTH: 'true',
        AGY_CDE_SEAMLESS_AUTH: 'true',
        AGY_LLM_GATEWAY_URL: 'https://gateway.example.test',
        AGY_LLM_GATEWAY_API_KEY: 'fake-gateway-key',
        CLOUD_ML_REGION: 'us-central1',
        CLOUDSDK_CORE_PROJECT: 'leaked-cloudsdk-project',
        CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT: 'sa@leaked.iam.gserviceaccount.com',
        GCE_METADATA_HOST: '127.0.0.1:18080',
        GCLOUD_PROJECT: 'leaked-gcloud-project',
        GCP_PROJECT: 'leaked-gcp-project',
        GEMINI_API_KEY: 'fake-gemini-api-key',
        GEMINI_DEFAULT_PROJECT: 'leaked-gemini-project',
        GOOGLE_API_KEY: 'fake-google-api-key',
        GOOGLE_APPLICATION_CREDENTIALS: inheritedCredsPath,
        GOOGLE_APPLICATION_CREDENTIALS_JSON: JSON.stringify({
          type: 'service_account',
          project_id: 'leaked-json-project',
        }),
        GOOGLE_CLOUD_LOCATION: 'us-central1',
        GOOGLE_CLOUD_PROJECT: 'leaked-cloud-project',
        GOOGLE_CLOUD_QUOTA_PROJECT: 'leaked-quota-project',
        GOOGLE_CLOUD_REGION: 'us-central1',
        GOOGLE_CREDENTIALS: JSON.stringify({ type: 'service_account' }),
        GOOGLE_GEMINI_BASE_URL: 'https://paid-gemini.example.test',
        GOOGLE_GENAI_API_VERSION: 'v1',
        GOOGLE_GENAI_USE_ENTERPRISE: 'true',
        GOOGLE_GENAI_USE_VERTEXAI: 'true',
        GOOGLE_VERTEX_BASE_URL: 'https://paid-vertex.example.test',
        VERTEX_AI_MODEL: 'gemini-4-neon',
        VERTEX_BASE_URL: 'https://vertex.example.test',
      }

      const exitCode = await runAgyCliAdapter(
        {
          provider: 'agy-ultra',
          payloads: { eventFilePath: runPath },
          artifacts: { statusPath, logPath },
        },
        {
          binaryPath: fakeAgyPath,
          model: 'gemini-4-neon',
          effort: 'xhigh',
          prompt: 'Subscription isolation test',
          ...adapterAuth,
        },
        {
          uploadArtifacts: async (artifacts) => artifacts,
          env: {
            PATH: process.env.PATH,
            HOME: homeDir,
            GITHUB_TOKEN: 'ghp_subscription_vcs_token',
            ...paidEnv,
          },
        },
      )

      expect(exitCode).toBe(0)
      const dump = JSON.parse(await readFile(envDumpPath, 'utf8')) as {
        env: Record<string, string | undefined>
        oauthSeedExists: boolean
        oauthSeedContent: string | null
        gitAskpassExists: boolean
      }
      for (const key of Object.keys(paidEnv)) {
        expect(dump.env[key], `expected ${key} to be stripped from child env`).toBeUndefined()
      }
      expect(dump.oauthSeedExists).toBe(true)
      expect(dump.oauthSeedContent).toBe(oauthSeedPayload)
      expect(dump.gitAskpassExists).toBe(true)
      expect(dump.env).toMatchObject({
        HOME: homeDir,
        GITHUB_TOKEN: 'ghp_subscription_vcs_token',
        GH_TOKEN: 'ghp_subscription_vcs_token',
        GIT_ASKPASS_TOKEN: 'ghp_subscription_vcs_token',
        GIT_ASKPASS_USERNAME: 'x-access-token',
        GIT_TERMINAL_PROMPT: '0',
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      })
      // Original inherited file on disk was neither staged nor deleted.
      expect(existsSync(inheritedCredsPath)).toBe(true)
    },
  )

  it('ignores malformed inherited ADC env vars in subscription mode without staging or failing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agents-agy-sub-malformed-env-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const homeDir = join(dir, 'home')
    const runPath = join(dir, 'run.json')
    const statusPath = join(dir, 'status.json')
    const logPath = join(dir, 'runner.log')
    const envDumpPath = join(dir, 'child-env.json')
    const fakeAgyPath = join(dir, 'fake-agy-sub-malformed')

    await writeFile(runPath, JSON.stringify({ implementation: { text: 'Malformed env test' } }))
    await writeFile(
      fakeAgyPath,
      `#!/usr/bin/env bun
import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(envDumpPath)}, JSON.stringify(process.env))
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-sub-m', status: 'SUCCESS', response: 'OK' } }))
`,
      'utf8',
    )
    await chmod(fakeAgyPath, 0o755)

    const exitCode = await runAgyCliAdapter(
      {
        provider: 'agy-ultra',
        payloads: { eventFilePath: runPath },
        artifacts: { statusPath, logPath },
      },
      { binaryPath: fakeAgyPath, model: 'gemini-4-neon', adcAuth: false, prompt: 'Malformed env test' },
      {
        uploadArtifacts: async (artifacts) => artifacts,
        env: {
          PATH: process.env.PATH,
          HOME: homeDir,
          AGY_ADC_AUTH: 'definitely-not-a-bool',
          GOOGLE_APPLICATION_CREDENTIALS: join(dir, 'nonexistent-adc.json'),
          GOOGLE_APPLICATION_CREDENTIALS_JSON: '{malformed-secret-json',
          GEMINI_API_KEY: 'fake-key',
          GOOGLE_API_KEY: 'fake-key',
          GOOGLE_CLOUD_QUOTA_PROJECT: 'proompteng',
        },
      },
    )

    expect(exitCode).toBe(0)
    const childEnv = JSON.parse(await readFile(envDumpPath, 'utf8')) as Record<string, string | undefined>
    expect(childEnv.AGY_ADC_AUTH).toBeUndefined()
    expect(childEnv.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined()
    expect(childEnv.GOOGLE_APPLICATION_CREDENTIALS_JSON).toBeUndefined()
    expect(childEnv.GEMINI_API_KEY).toBeUndefined()
    expect(childEnv.GOOGLE_API_KEY).toBeUndefined()
    expect(childEnv.GOOGLE_CLOUD_QUOTA_PROJECT).toBeUndefined()
  })

  it('preserves explicit adcAuth: true with an existing valid GOOGLE_APPLICATION_CREDENTIALS file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agents-agy-explicit-file-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const homeDir = join(dir, 'home')
    const credsPath = join(dir, 'existing-adc.json')
    const runPath = join(dir, 'run.json')
    const statusPath = join(dir, 'status.json')
    const logPath = join(dir, 'runner.log')
    const envDumpPath = join(dir, 'child-env.json')
    const fakeAgyPath = join(dir, 'fake-agy-explicit-file')

    await writeFile(credsPath, JSON.stringify({ type: 'authorized_user', quota_project_id: 'external-qp' }), {
      mode: 0o600,
    })
    await writeFile(runPath, JSON.stringify({ implementation: { text: 'Explicit ADC file test' } }))
    await writeFile(
      fakeAgyPath,
      `#!/usr/bin/env bun
import { existsSync, writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(envDumpPath)}, JSON.stringify({
  adcAuth: process.env.AGY_ADC_AUTH,
  credsPath: process.env.GOOGLE_APPLICATION_CREDENTIALS,
  credsExists: Boolean(process.env.GOOGLE_APPLICATION_CREDENTIALS && existsSync(process.env.GOOGLE_APPLICATION_CREDENTIALS)),
  rawCredsLeaked: Boolean(process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON),
  quotaProject: process.env.GOOGLE_CLOUD_QUOTA_PROJECT,
  location: process.env.GOOGLE_CLOUD_LOCATION,
  geminiApiKey: process.env.GEMINI_API_KEY,
}))
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-adc-file', status: 'SUCCESS', response: 'OK' } }))
`,
      'utf8',
    )
    await chmod(fakeAgyPath, 0o755)

    const exitCode = await runAgyCliAdapter(
      {
        provider: 'external-adc',
        payloads: { eventFilePath: runPath },
        artifacts: { statusPath, logPath },
      },
      { binaryPath: fakeAgyPath, model: 'gemini-4-neon', adcAuth: true, quotaProject: 'external-qp', prompt: 'OK' },
      {
        uploadArtifacts: async (artifacts) => artifacts,
        env: {
          PATH: process.env.PATH,
          HOME: homeDir,
          GOOGLE_APPLICATION_CREDENTIALS: credsPath,
          GOOGLE_APPLICATION_CREDENTIALS_JSON: '{"should":"be-stripped"}',
          GEMINI_API_KEY: 'should-not-leak',
        },
      },
    )

    expect(exitCode).toBe(0)
    const seen = JSON.parse(await readFile(envDumpPath, 'utf8'))
    expect(seen).toEqual({
      adcAuth: 'true',
      credsPath,
      credsExists: true,
      rawCredsLeaked: false,
      quotaProject: 'external-qp',
      location: 'global',
    })
    // Pre-existing credentials file must remain intact after run.
    expect(existsSync(credsPath)).toBe(true)
  })

  it('fails closed without spawning child or silently switching on invalid explicit paid configs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agents-agy-invalid-paid-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const homeDir = join(dir, 'home')
    const runPath = join(dir, 'run.json')
    const spawnedSentinel = join(dir, 'child-was-spawned')
    const fakeAgyPath = join(dir, 'fake-agy-never-spawn')
    const malformedCredsFile = join(dir, 'malformed-creds.json')
    const paidSettingsFile = join(dir, 'paid-settings.json')

    await writeFile(runPath, JSON.stringify({ implementation: { text: 'Should fail before spawn' } }))
    await writeFile(malformedCredsFile, 'secret-file-not-json', 'utf8')
    await writeFile(paidSettingsFile, JSON.stringify({ modelProvider: 'gemini' }), 'utf8')
    await writeFile(
      fakeAgyPath,
      `#!/usr/bin/env bun
import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(spawnedSentinel)}, 'spawned')
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-bad', status: 'SUCCESS', response: 'OK' } }))
`,
      'utf8',
    )
    await chmod(fakeAgyPath, 0o755)

    const cases: Array<{
      name: string
      adapter: Record<string, unknown>
      env?: Record<string, string | undefined>
      expectedError: string
    }> = [
      {
        name: 'string "true" adcAuth',
        adapter: { adcAuth: 'true' },
        expectedError: 'agy-cli adapter.adcAuth must be a boolean when provided',
      },
      {
        name: 'string "false" adcAuth',
        adapter: { adcAuth: 'false' },
        expectedError: 'agy-cli adapter.adcAuth must be a boolean when provided',
      },
      {
        name: 'null adcAuth',
        adapter: { adcAuth: null },
        expectedError: 'agy-cli adapter.adcAuth must be a boolean when provided',
      },
      {
        name: 'quotaProject with omitted adcAuth',
        adapter: { quotaProject: 'proompteng' },
        expectedError: 'agy-cli adapter.quotaProject requires explicit adcAuth: true',
      },
      {
        name: 'quotaProject with adcAuth: false',
        adapter: { adcAuth: false, quotaProject: 'proompteng' },
        expectedError: 'agy-cli adapter.quotaProject requires explicit adcAuth: true',
      },
      {
        name: 'credentialsEnvVar with omitted adcAuth',
        adapter: { credentialsEnvVar: 'CUSTOM_ADC_JSON' },
        expectedError: 'agy-cli adapter.credentialsEnvVar requires explicit adcAuth: true',
      },
      {
        name: 'credentialsEnvVar with adcAuth: false',
        adapter: { adcAuth: false, credentialsEnvVar: 'CUSTOM_ADC_JSON' },
        expectedError: 'agy-cli adapter.credentialsEnvVar requires explicit adcAuth: true',
      },
      {
        name: 'paid settings object in subscription mode',
        adapter: { adcAuth: false, settings: { modelProvider: 'gemini' } },
        expectedError: 'agy-cli adapter.settings cannot configure paid model authentication in subscription mode',
      },
      {
        name: 'paid settings file in subscription mode',
        adapter: { adcAuth: false, settings: paidSettingsFile },
        expectedError: 'agy-cli adapter.settings cannot configure paid model authentication in subscription mode',
      },
      {
        name: 'explicit adcAuth: true without credentials',
        adapter: { adcAuth: true },
        expectedError:
          'agy-cli adapter with adcAuth: true requires GOOGLE_APPLICATION_CREDENTIALS or GOOGLE_APPLICATION_CREDENTIALS_JSON',
      },
      {
        name: 'explicit adcAuth: true with nonexistent GOOGLE_APPLICATION_CREDENTIALS',
        adapter: { adcAuth: true },
        env: { GOOGLE_APPLICATION_CREDENTIALS: join(dir, 'does-not-exist.json') },
        expectedError: 'GOOGLE_APPLICATION_CREDENTIALS does not point to an existing file',
      },
      {
        name: 'explicit adcAuth: true with malformed GOOGLE_APPLICATION_CREDENTIALS file',
        adapter: { adcAuth: true },
        env: { GOOGLE_APPLICATION_CREDENTIALS: malformedCredsFile },
        expectedError: 'GOOGLE_APPLICATION_CREDENTIALS does not contain valid JSON',
      },
      {
        name: 'explicit adcAuth: true with malformed GOOGLE_APPLICATION_CREDENTIALS_JSON',
        adapter: { adcAuth: true },
        env: { GOOGLE_APPLICATION_CREDENTIALS_JSON: 'raw-secret-not-json' },
        expectedError: 'GOOGLE_APPLICATION_CREDENTIALS_JSON does not contain valid JSON',
      },
    ]

    for (const [index, testCase] of cases.entries()) {
      const statusPath = join(dir, `status-${index}.json`)
      const logPath = join(dir, `runner-${index}.log`)
      await expect(
        runAgyCliAdapter(
          {
            provider: 'google',
            payloads: { eventFilePath: runPath },
            artifacts: { statusPath, logPath },
          },
          { binaryPath: fakeAgyPath, model: 'gemini-4-neon', prompt: 'Should fail', ...(testCase.adapter as object) },
          {
            uploadArtifacts: async (artifacts) => artifacts,
            env: {
              PATH: process.env.PATH,
              HOME: homeDir,
              ...testCase.env,
            },
          },
        ),
        testCase.name,
      ).rejects.toThrow(testCase.expectedError)

      const status = JSON.parse(await readFile(statusPath, 'utf8'))
      expect(status, testCase.name).toMatchObject({
        adapter: 'agy-cli',
        status: 'failed',
        exitCode: 1,
      })
      expect(status.error, testCase.name).toContain(testCase.expectedError)
      expect(status.error, testCase.name).not.toContain('secret-file-not-json')
      expect(status.error, testCase.name).not.toContain('raw-secret-not-json')
    }

    expect(existsSync(spawnedSentinel)).toBe(false)
  })

  it('parses authoritative agy v1.5.18 run_command envelopes and rejects unframed or spoofed output', () => {
    const stamped = (code: number, body: string) =>
      `Created At: 2026-12-13T05:52:42Z\nCompleted At: 2026-12-13T05:52:43Z\nCommand exited with code ${code}.\n\n${body}`

    expect(parseAgyRunCommandExitCode(stamped(0, 'Command output:\nok\n'))).toBe(0)
    expect(parseAgyRunCommandExitCode(stamped(127, 'Command output:\nsh: 1: missing-bin: not found\n'))).toBe(127)
    expect(parseAgyRunCommandExitCode(stamped(1, 'No output from the command.'))).toBe(1)
    expect(parseAgyRunCommandExitCode('Command exited with code 127.\n\nNo output from the command.')).toBe(127)
    expect(parseAgyRunCommandExitCode('Command exited with code 0.\n\nCommand output:\nok\n')).toBe(0)
    expect(
      parseAgyRunCommandExitCode(
        `Created At: 2026-12-13T05:52:42+00:00\nCompleted At: 2026-12-13T05:52:43-07:00\nCommand exited with code 2.\n\nCommand output:\nerr\n`,
      ),
    ).toBe(2)

    // Middle-truncated outputs from tooldecorators.truncateOutput (with and without saved file URI).
    expect(
      parseAgyRunCommandExitCode(
        `The tool's output was truncated due to being too long. You can find the full output in a file at file:///tmp/steps/27/output.txt.\n\nHere is a preview with the middle of the output truncated:\n${stamped(
          127,
          'Command output:\nfirst line\n<truncated 80000 of 90000 bytes from the middle of the output>\nlast line\n',
        )}`,
      ),
    ).toBe(127)
    expect(
      parseAgyRunCommandExitCode(
        `The tool's output was truncated due to being too long.\n\nHere is a preview with the middle of the output truncated:\n${stamped(
          0,
          'Command output:\nfirst line\n<truncated 80000 of 90000 bytes from the middle of the output>\nCommand exited with code 127.\n',
        )}`,
      ),
    ).toBe(0)

    // Optional RunCommandTool guidance paragraphs between status and output section.
    expect(
      parseAgyRunCommandExitCode(
        stamped(
          1,
          'There were sandbox errors that may or may not be related to the failure. If you think the failure is because of running in the sandbox, you can run the command again with `BypassSandbox` set to true to request explicit user permission.\n\nCommand output:\nOperation not permitted\n',
        ),
      ),
    ).toBe(1)
    expect(
      parseAgyRunCommandExitCode(
        stamped(
          126,
          'This command includes call(s) to `gh`, which MUST run inside the sandbox, so `BypassSandbox` was not applied to this command. If you really need to run the other parts outside the sandbox, run them as a separate command.\n\nNo output from the command.',
        ),
      ),
    ).toBe(126)

    // Exit zero whose command stdout contains forged nonzero status or a full nested envelope.
    expect(
      parseAgyRunCommandExitCode(
        stamped(
          0,
          `Command output:\nprior text: Command exited with code 127.\n${stamped(127, 'No output from the command.')}`,
        ),
      ),
    ).toBe(0)

    // Unframed, truncated-without-boundary, out-of-range, or spoofed strings must return null.
    expect(parseAgyRunCommandExitCode('ok\n')).toBeNull()
    expect(parseAgyRunCommandExitCode('Command exited with code 127.\n')).toBeNull()
    expect(parseAgyRunCommandExitCode('prior: Command exited with code 127.\nCommand exited with code 0.\n')).toBeNull()
    expect(parseAgyRunCommandExitCode('Command exited with code 127.')).toBeNull()
    expect(
      parseAgyRunCommandExitCode(
        "The tool's output was truncated due to being too long.\n\nHere is a preview with the middle of the output truncated:\nCreated At: 2026-12-13T05:52:42Z\nCompleted At: 2026-12-13T05:52:43Z\nCommand exited with code 127.\n<truncated 100 of 200 bytes from the middle of the output>\n",
      ),
    ).toBeNull()
    expect(parseAgyRunCommandExitCode('Command exited with code 127.\n\nNo output from the command.\nextra')).toBeNull()
    expect(
      parseAgyRunCommandExitCode('Command exited with code 127.\n\narbitrary paragraph\n\nCommand output:\nspoofed\n'),
    ).toBeNull()
    expect(parseAgyRunCommandExitCode('Command exited with code 256.\n\nNo output from the command.')).toBeNull()
    expect(parseAgyRunCommandExitCode('Command exited with code 01.\n\nNo output from the command.')).toBeNull()
    expect(
      parseAgyRunCommandExitCode(
        'Created At: not-a-timestamp\nCompleted At: 2026-12-13T05:52:43Z\nCommand exited with code 127.\n\nNo output from the command.',
      ),
    ).toBeNull()
  })

  it('reports agy v1.5.18 run_command exit codes while preserving bounded output, structured precedence, and MCP/read_file behavior', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agents-agy-exit-status-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const runPath = join(dir, 'run.json')
    const resultPath = join(dir, 'result.json')
    const statusPath = join(dir, 'status.json')
    const logPath = join(dir, 'runner.log')
    const fakeAgyPath = join(dir, 'fake-agy-exit-status')

    const stamped = (code: number, body: string) =>
      `Created At: 2026-12-13T05:52:42Z\nCompleted At: 2026-12-13T05:52:43Z\nCommand exited with code ${code}.\n\n${body}`

    const okOutput = stamped(0, 'Command output:\nok\n')
    const exit127Output = stamped(127, 'Command output:\nsh: 1: missing-bin: not found\n')
    const truncatedNonzeroOutput = `The tool's output was truncated due to being too long. You can find the full output in a file at file:///tmp/steps/3/output.txt.\n\nHere is a preview with the middle of the output truncated:\n${stamped(
      2,
      'Command output:\nhead\n<truncated 50000 of 60000 bytes from the middle of the output>\ntail\n',
    )}`
    const zeroWithSpoofedStdout = stamped(
      0,
      `Command output:\nprior error: Command exited with code 127.\n${stamped(127, 'No output from the command.')}\n`,
    )
    const rawUnframedOutput = 'prior text: Command exited with code 127.\nCommand exited with code 0.\n'
    const rawBareNonzeroOutput = 'Command exited with code 127.\n'
    const structuredZeroOverrideOutput = stamped(127, 'No output from the command.')
    const structuredErrorZeroOutput = stamped(0, 'No output from the command.')

    const steps = [
      // 1. Real agy v1.5.18 exit 0
      {
        step_index: 1,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'run_command',
        duration_seconds: 0.05,
        tool_info: { name: 'run_command', parameters: { CommandLine: 'echo ok' }, output: okOutput },
      },
      // 2. Real agy v1.5.18 exit 127 with state DONE and no error field
      {
        step_index: 2,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'run_command',
        duration_seconds: 0.08,
        tool_info: { name: 'run_command', parameters: { CommandLine: 'missing-bin' }, output: exit127Output },
      },
      // 3. Real agy v1.5.18 truncated nonzero exit 2 with state DONE and no error field
      {
        step_index: 3,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'run_command',
        duration_seconds: 0.14,
        tool_info: {
          name: 'run_command',
          parameters: { CommandLine: 'noisy-fail' },
          output: truncatedNonzeroOutput,
        },
      },
      // 4. Real agy v1.5.18 exit 0 with malicious stdout mimicking nonzero exit
      {
        step_index: 4,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'run_command',
        duration_seconds: 0.03,
        tool_info: {
          name: 'run_command',
          parameters: { CommandLine: 'printf fake' },
          output: zeroWithSpoofedStdout,
        },
      },
      // 5. Raw unframed stdout mentioning nonzero then zero -> must not infer failure
      {
        step_index: 5,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'run_command',
        duration_seconds: 0.02,
        tool_info: { name: 'run_command', parameters: { CommandLine: 'echo raw1' }, output: rawUnframedOutput },
      },
      // 6. Bare unframed "Command exited with code 127." without envelope boundary -> must not infer failure
      {
        step_index: 6,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'run_command',
        duration_seconds: 0.02,
        tool_info: { name: 'run_command', parameters: { CommandLine: 'echo raw2' }, output: rawBareNonzeroOutput },
      },
      // 7. Failed run_command call with state ERROR and structured tool_info.error
      {
        step_index: 7,
        state: 'ERROR',
        step_type: 'tool',
        tool_name: 'run_command',
        duration_seconds: 0.1,
        tool_info: {
          name: 'run_command',
          parameters: { CommandLine: 'sleep 60' },
          error: { type: 'TOOL_ERROR', message: 'command was terminated by a signal: context canceled' },
        },
      },
      // 8. Structured exit_code: 0 remains authoritative over output text
      {
        step_index: 8,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'run_command',
        duration_seconds: 0.04,
        tool_info: {
          name: 'run_command',
          parameters: { CommandLine: 'explicit-zero' },
          exit_code: 0,
          output: structuredZeroOverrideOutput,
        },
      },
      // 9. Structured state ERROR + error remains authoritative even if output envelope says code 0
      {
        step_index: 9,
        state: 'ERROR',
        step_type: 'tool',
        tool_name: 'run_command',
        duration_seconds: 0.04,
        tool_info: {
          name: 'run_command',
          parameters: { CommandLine: 'denied-cmd' },
          output: structuredErrorZeroOutput,
          error: { type: 'TOOL_ERROR', message: 'PERMISSION_DENIED' },
        },
      },
      // 10. File read whose content looks like a nonzero run_command envelope -> unchanged (not failed)
      {
        step_index: 10,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'read_file',
        duration_seconds: 0.01,
        tool_info: {
          name: 'read_file',
          parameters: { Path: '/workspace/lab/fixture.txt' },
          output: exit127Output,
        },
      },
      // 11. MCP call whose output looks like a nonzero run_command envelope -> unchanged (not failed)
      {
        step_index: 11,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'call_mcp_tool',
        duration_seconds: 0.02,
        tool_info: {
          name: 'call_mcp_tool',
          parameters: { ServerName: 'agents_memory', ToolName: 'retrieve_memory' },
          output: exit127Output,
        },
      },
      // 12. Failing MCP call still counts as an MCP error
      {
        step_index: 12,
        state: 'ERROR',
        step_type: 'tool',
        tool_name: 'call_mcp_tool',
        duration_seconds: 0.02,
        tool_info: {
          name: 'call_mcp_tool',
          parameters: { ServerName: 'agents_memory', ToolName: 'persist_memory' },
          error: { type: 'TOOL_ERROR', message: 'UNAVAILABLE' },
        },
      },
    ]

    await writeFile(runPath, JSON.stringify({ implementation: { text: 'Exit status regression test' } }))
    await writeFile(
      fakeAgyPath,
      `#!/usr/bin/env bun
const steps = ${JSON.stringify(steps)}
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-exit-1' }))
for (const step of steps) {
  console.log(JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: 'conv-exit-1',
      step_index: step.step_index,
      state: 'ACTIVE',
      step_type: step.step_type,
      tool_name: step.tool_name,
      tool_info: { name: step.tool_info.name, parameters: step.tool_info.parameters },
    },
  }))
  if (step.step_index === 2) {
    // A second ACTIVE update must not prematurely close the step even if output is present.
    console.log(JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: 'conv-exit-1',
        step_index: step.step_index,
        state: 'ACTIVE',
        step_type: step.step_type,
        tool_name: step.tool_name,
        tool_info: {
          name: step.tool_info.name,
          parameters: step.tool_info.parameters,
          output: 'Created At: 2026-12-13T05:52:42Z\\nCompleted At: 2026-12-13T05:52:43Z\\nCommand exited with code 1.\\n\\nNo output from the command.',
        },
      },
    }))
  }
  console.log(JSON.stringify({
    event: 'step_update',
    step_update: { conversation_id: 'conv-exit-1', ...step },
  }))
}
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-exit-1', status: 'SUCCESS', response: 'Done' } }))
`,
      'utf8',
    )
    await chmod(fakeAgyPath, 0o755)

    const exitCode = await runAgyCliAdapter(
      {
        provider: 'google',
        payloads: { eventFilePath: runPath },
        artifacts: { resultPath, statusPath, logPath },
      },
      { binaryPath: fakeAgyPath, model: 'gemini-4-neon', prompt: 'Exit status regression test' },
      { uploadArtifacts: async (artifacts) => artifacts, env: { ...process.env, HOME: join(dir, 'home') } },
    )

    expect(exitCode).toBe(0)

    const completedTools = (await readFile(logPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { event?: Record<string, unknown> })
      .map((entry) => entry.event)
      .filter((event): event is Record<string, unknown> => event?.type === 'tool' && event.status === 'completed')

    const byId = new Map(completedTools.map((event) => [event.id, event]))
    expect(byId.get('step-1')).toMatchObject({ exitCode: 0, output: okOutput })
    expect(byId.get('step-1')?.failed).toBeUndefined()

    expect(byId.get('step-2')).toMatchObject({ exitCode: 127, failed: true, output: exit127Output })
    expect(byId.get('step-3')).toMatchObject({ exitCode: 2, failed: true, output: truncatedNonzeroOutput })

    expect(byId.get('step-4')).toMatchObject({ exitCode: 0, output: zeroWithSpoofedStdout })
    expect(byId.get('step-4')?.failed).toBeUndefined()

    expect(byId.get('step-5')).toMatchObject({ exitCode: 0, output: rawUnframedOutput })
    expect(byId.get('step-5')?.failed).toBeUndefined()

    expect(byId.get('step-6')).toMatchObject({ exitCode: 0, output: rawBareNonzeroOutput })
    expect(byId.get('step-6')?.failed).toBeUndefined()

    expect(byId.get('step-7')).toMatchObject({ exitCode: 1, failed: true })

    expect(byId.get('step-8')).toMatchObject({ exitCode: 0, output: structuredZeroOverrideOutput })
    expect(byId.get('step-8')?.failed).toBeUndefined()

    expect(byId.get('step-9')).toMatchObject({ exitCode: 0, failed: true, output: structuredErrorZeroOutput })

    expect(byId.get('step-10')).toMatchObject({ kind: 'dynamicToolCall', exitCode: 0, output: exit127Output })
    expect(byId.get('step-10')?.failed).toBeUndefined()

    expect(byId.get('step-11')).toMatchObject({
      kind: 'mcpToolCall',
      server: 'agents_memory',
      exitCode: 0,
      output: exit127Output,
    })
    expect(byId.get('step-11')?.failed).toBeUndefined()

    expect(byId.get('step-12')).toMatchObject({
      kind: 'mcpToolCall',
      server: 'agents_memory',
      exitCode: 1,
      failed: true,
    })

    const result = JSON.parse(await readFile(resultPath, 'utf8'))
    expect(result.trajectory).toMatchObject({
      commandTotal: 9,
      commandFailed: 4,
      mcpCallErrors: 1,
    })
    expect(result.trajectory.toolStats).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tool: 'run_command', calls: 9, errors: 4, lastErrorCode: 'PERMISSION_DENIED' }),
        expect.objectContaining({ tool: 'read_file', calls: 1, errors: 0, lastErrorCode: null }),
        expect.objectContaining({ tool: 'agents_memory/call_mcp_tool', calls: 2, errors: 1 }),
      ]),
    )

    const status = JSON.parse(await readFile(statusPath, 'utf8'))
    expect(status.telemetry.mcpTools).toEqual([{ server: 'agents_memory', calls: 2, errors: 1 }])
  })

  it('surfaces EXIT_127 and repeated_tool_errors when agy run_command repeatedly exits 127 with state DONE', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agents-agy-stuck-127-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const runPath = join(dir, 'run.json')
    const resultPath = join(dir, 'result.json')
    const statusPath = join(dir, 'status.json')
    const logPath = join(dir, 'runner.log')
    const fakeAgyPath = join(dir, 'fake-agy-stuck-127')

    await writeFile(runPath, JSON.stringify({ implementation: { text: 'Stuck loop test' } }))
    await writeFile(
      fakeAgyPath,
      `#!/usr/bin/env bun
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-127' }))
for (const [idx, cmd] of ['missing-a', 'missing-b', 'missing-c'].entries()) {
  const stepIndex = idx + 1
  console.log(JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: 'conv-127',
      step_index: stepIndex,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'run_command',
      duration_seconds: 0.05,
      tool_info: {
        name: 'run_command',
        parameters: { CommandLine: cmd },
        output: 'Created At: 2026-12-13T05:52:42Z\\nCompleted At: 2026-12-13T05:52:43Z\\nCommand exited with code 127.\\n\\nCommand output:\\nsh: 1: ' + cmd + ': not found\\n',
      },
    },
  }))
}
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-127', status: 'SUCCESS', response: 'Done' } }))
`,
      'utf8',
    )
    await chmod(fakeAgyPath, 0o755)

    const exitCode = await runAgyCliAdapter(
      {
        provider: 'google',
        payloads: { eventFilePath: runPath },
        artifacts: { resultPath, statusPath, logPath },
      },
      { binaryPath: fakeAgyPath, model: 'gemini-4-neon', prompt: 'Stuck loop test' },
      { uploadArtifacts: async (artifacts) => artifacts, env: { ...process.env, HOME: join(dir, 'home') } },
    )

    expect(exitCode).toBe(0)
    const result = JSON.parse(await readFile(resultPath, 'utf8'))
    expect(result.trajectory).toMatchObject({
      commandTotal: 3,
      commandFailed: 3,
      consecutiveToolErrors: 3,
      stuckReason: 'repeated_tool_errors',
      toolStats: [{ tool: 'run_command', calls: 3, errors: 3, maxDurationMs: 50, lastErrorCode: 'EXIT_127' }],
    })
  })

  it('parses only explicit finite AGY subscription-quota resets <= 60m and validates conversation IDs strictly', () => {
    expect(
      parseAgySubscriptionQuotaReset(
        'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 53m57s.',
      ),
    ).toEqual({ resetMs: (53 * 60 + 57) * 1000, resetText: '53m57s' })
    expect(
      parseAgySubscriptionQuotaReset(
        'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 53m28s.',
      ),
    ).toEqual({ resetMs: (53 * 60 + 28) * 1000, resetText: '53m28s' })
    expect(parseAgySubscriptionQuotaReset('Individual quota reached. Resets in 45s.')).toEqual({
      resetMs: 45_000,
      resetText: '45s',
    })
    expect(
      parseAgySubscriptionQuotaReset(
        'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 60m.',
      ),
    ).toEqual({ resetMs: MAX_AGY_QUOTA_RESET_MS, resetText: '60m' })
    expect(
      parseAgySubscriptionQuotaReset(
        'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h0m0s.',
      ),
    ).toEqual({ resetMs: MAX_AGY_QUOTA_RESET_MS, resetText: '1h0m0s' })
    expect(
      parseAgySubscriptionQuotaReset(
        'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3600s.',
      ),
    ).toEqual({ resetMs: MAX_AGY_QUOTA_RESET_MS, resetText: '3600s' })
    expect(
      parseAgySubscriptionQuotaReset(
        'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 5m07s.',
      ),
    ).toEqual({ resetMs: 307_000, resetText: '5m07s' })

    const rejected = [
      undefined,
      '',
      'Individual quota reached.',
      'Individual quota reached. Please upgrade your subscription to increase your limits.',
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 60m1s.',
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h0m1s.',
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 61m.',
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3601s.',
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h.',
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 0s.',
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 0m0s.',
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 0h0m0s.',
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 53m60s.',
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h60m.',
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 005m.',
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 53m 57s.',
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 500ms.',
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1d.',
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in -5m.',
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 5.5m.',
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets at 2026-12-13T16:00:00Z.',
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 5m. extra',
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 5m.\nmore',
      'Tool error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 5m.',
      'HTTP 429 Too Many Requests',
      'RESOURCE_EXHAUSTED: 429',
      'Quota exceeded. Resets in 5m.',
    ]
    for (const candidate of rejected) {
      expect(parseAgySubscriptionQuotaReset(candidate), String(candidate)).toBeNull()
    }

    expect(
      isAgySubscriptionQuotaError(
        'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h.',
      ),
    ).toBe(true)
    expect(isAgySubscriptionQuotaError('HTTP 429 Too Many Requests')).toBe(false)
    expect(isAgySubscriptionQuotaError('Tool error: Individual quota reached. Resets in 5m.')).toBe(false)

    expect(isValidAgyConversationId('c1e4be0c-5f86-4b52-8ae2-e450a8d9ebe9')).toBe(true)
    expect(isValidAgyConversationId('conv-neon-1')).toBe(true)
    expect(isValidAgyConversationId('')).toBe(false)
    expect(isValidAgyConversationId('--model=paid')).toBe(false)
    expect(isValidAgyConversationId('-r')).toBe(false)
    expect(isValidAgyConversationId('conv with space')).toBe(false)
    expect(isValidAgyConversationId('conv\nnewline')).toBe(false)
    expect(isValidAgyConversationId('../escape')).toBe(false)
    expect(isValidAgyConversationId('a'.repeat(257))).toBe(false)
  })

  it('waits once until reset via real timer and resumes the owned conversation in the same workspace without changing auth or model', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    vi.setSystemTime(new Date('2026-12-13T15:00:00.000Z'))

    const dir = await mkdtemp(join(tmpdir(), 'agents-agy-quota-resume-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const homeDir = join(dir, 'home')
    const oauthDir = join(homeDir, '.gemini', 'antigravity-cli')
    const oauthSeedPath = join(oauthDir, 'antigravity-oauth-token')
    const workspaceDir = join(dir, 'workspace')
    const runPath = join(dir, 'run.json')
    const resultPath = join(dir, 'result.json')
    const statusPath = join(dir, 'status.json')
    const logPath = join(dir, 'runner.log')
    const invocationsPath = join(dir, 'invocations.jsonl')
    const fakeAgyPath = join(dir, 'fake-agy-quota-resume')

    const oauthPayload = JSON.stringify({ token: { refresh_token: 'ultra-personal-seed' } })
    await mkdir(oauthDir, { recursive: true })
    await mkdir(workspaceDir, { recursive: true })
    await writeFile(oauthSeedPath, oauthPayload, { mode: 0o600 })
    await writeFile(runPath, JSON.stringify({ implementation: { text: 'Original long task' } }))
    await writeFile(
      fakeAgyPath,
      `#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const stdinLine = readFileSync(0, 'utf8').trim()
const input = JSON.parse(stdinLine).message.content
const args = process.argv.slice(2)
const isResume = args.includes('--resume')
const oauthPath = join(process.env.HOME ?? '', '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
appendFileSync(${JSON.stringify(invocationsPath)}, JSON.stringify({
  args,
  input,
  cwd: process.cwd(),
  adcAuth: process.env.AGY_ADC_AUTH,
  geminiApiKey: process.env.GEMINI_API_KEY,
  googleCreds: process.env.GOOGLE_APPLICATION_CREDENTIALS,
  oauthIntact: existsSync(oauthPath) && readFileSync(oauthPath, 'utf8') === ${JSON.stringify(oauthPayload)},
  workspaceProgressPresent: existsSync(join(process.cwd(), 'turn1-work.txt')),
}) + '\\n')
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-ultra-53m57s' }))
if (!isResume) {
  writeFileSync(join(process.cwd(), 'turn1-work.txt'), 'kept-in-workspace')
  console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-ultra-53m57s', step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'echo step1' } } } }))
  console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-ultra-53m57s', step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'run_command', duration_seconds: 0.1, tool_info: { name: 'run_command', parameters: { CommandLine: 'echo step1' }, output: 'Command exited with code 0.\\n\\nCommand output:\\nstep1\\n' } } }))
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-ultra-53m57s', status: 'ERROR', response: '', error: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 53m57s.' } }))
  process.exit(1)
}
console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-ultra-53m57s', step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'echo step2' } } } }))
console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-ultra-53m57s', step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'run_command', duration_seconds: 0.2, tool_info: { name: 'run_command', parameters: { CommandLine: 'echo step2' }, output: 'Command exited with code 0.\\n\\nCommand output:\\nstep2\\n' } } }))
console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-ultra-53m57s', step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: 'Completed after reset' } }))
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-ultra-53m57s', status: 'SUCCESS', response: 'Completed after reset' } }))
`,
      'utf8',
    )
    await chmod(fakeAgyPath, 0o755)

    const snapshots: RunnerTelemetry[] = []
    let queuedResolve: () => void = () => {}
    const waitQueued = new Promise<void>((resolve) => {
      queuedResolve = resolve
    })
    const expectedWaitMs = (53 * 60 + 57) * 1000 + DEFAULT_AGY_QUOTA_RESET_BUFFER_MS

    const runPromise = runAgyCliAdapter(
      {
        provider: 'agy-ultra',
        payloads: { eventFilePath: runPath },
        artifacts: { resultPath, statusPath, logPath },
      },
      {
        binaryPath: fakeAgyPath,
        cwd: workspaceDir,
        model: 'gemini-4-neon',
        effort: 'xhigh',
        adcAuth: false,
        prompt: 'Original long task',
      },
      {
        uploadArtifacts: async (artifacts) => artifacts,
        publishTelemetry: async (snapshot) => {
          snapshots.push(snapshot)
          if (snapshot.quota?.limitId === 'agy-subscription') queuedResolve()
        },
        env: {
          PATH: process.env.PATH,
          HOME: homeDir,
          AGENT_RUN_NAME: 'agy-ultra-test-1',
          AGY_ADC_AUTH: 'true',
          GEMINI_API_KEY: 'must-stay-stripped',
          GOOGLE_APPLICATION_CREDENTIALS: '/nonexistent/paid.json',
        },
      },
    )

    await waitQueued

    // Just before reset expires, only turn 1 has run (no busy loop or early retry).
    await vi.advanceTimersByTimeAsync(expectedWaitMs - 1)
    const beforeResetInvocations = (await readFile(invocationsPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(beforeResetInvocations).toHaveLength(1)
    expect(snapshots.some((snapshot) => snapshot.quota?.limitId === 'agy-subscription')).toBe(true)

    // At the exact reset boundary, turn 2 starts and finishes the run.
    await vi.advanceTimersByTimeAsync(1)
    expect(await runPromise).toBe(0)

    const invocations = (await readFile(invocationsPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(invocations).toHaveLength(2)
    expect(invocations[0]).toMatchObject({
      cwd: workspaceDir,
      oauthIntact: true,
      workspaceProgressPresent: false,
    })
    expect(invocations[0].args).not.toContain('--resume')
    expect(invocations[1]).toMatchObject({
      cwd: workspaceDir,
      oauthIntact: true,
      workspaceProgressPresent: true,
    })
    expect(invocations[1].args).toEqual([...invocations[0].args, '--resume', 'conv-ultra-53m57s'])
    expect(invocations[1].adcAuth).toBeUndefined()
    expect(invocations[1].geminiApiKey).toBeUndefined()
    expect(invocations[1].googleCreds).toBeUndefined()
    expect(invocations[1].input).not.toContain('Original long task')
    expect(invocations[1].input).toContain('do not redo completed changes')
    expect(invocations[1].input).toContain('do not replay already-completed external actions')
    expect(await readFile(oauthSeedPath, 'utf8')).toBe(oauthPayload)

    const events = (await readFile(logPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { event?: Record<string, unknown> })
      .map((entry) => entry.event)
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'quota_reset_wait_queued',
        adapter: 'agy-cli',
        threadId: 'conv-ultra-53m57s',
        turnId: 'turn-1',
        attempt: 1,
        maxAttempts: 1,
        resetText: '53m57s',
        resetMs: (53 * 60 + 57) * 1000,
        waitMs: expectedWaitMs,
      }),
    )
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'quota_reset_continuation_started',
        adapter: 'agy-cli',
        threadId: 'conv-ultra-53m57s',
        previousTurnId: 'turn-1',
        turnId: 'turn-2',
        attempt: 1,
        waitedMs: expectedWaitMs,
        steeringDirectives: 0,
      }),
    )

    const result = JSON.parse(await readFile(resultPath, 'utf8'))
    expect(result).toMatchObject({
      threadId: 'conv-ultra-53m57s',
      responseText: 'Completed after reset',
      trajectory: expect.objectContaining({ commandTotal: 2, commandFailed: 0 }),
    })

    const status = JSON.parse(await readFile(statusPath, 'utf8'))
    expect(status).toMatchObject({
      status: 'succeeded',
      exitCode: 0,
      threadId: 'conv-ultra-53m57s',
      model: 'gemini-4-neon',
      effort: 'xhigh',
      telemetry: expect.objectContaining({
        state: 'finished',
        threadId: 'conv-ultra-53m57s',
        quota: expect.objectContaining({
          limitId: 'agy-subscription',
          limitName: 'Individual quota',
          primary: expect.objectContaining({ usedPercent: 100, windowDurationMins: null }),
          secondary: null,
        }),
      }),
    })
  })

  it('aborts promptly on cancellation while waiting for a real 53m28s quota reset without spawning another turn', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agents-agy-quota-abort-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const runPath = join(dir, 'run.json')
    const resultPath = join(dir, 'result.json')
    const statusPath = join(dir, 'status.json')
    const logPath = join(dir, 'runner.log')
    const spawnCountPath = join(dir, 'spawns.txt')
    const fakeAgyPath = join(dir, 'fake-agy-quota-abort')

    await writeFile(runPath, JSON.stringify({ implementation: { text: 'Cancel during wait' } }))
    await writeFile(
      fakeAgyPath,
      `#!/usr/bin/env bun
import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(spawnCountPath)}, '1\\n')
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-abort-wait' }))
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-abort-wait', status: 'ERROR', response: '', error: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 53m28s.' } }))
process.exit(1)
`,
      'utf8',
    )
    await chmod(fakeAgyPath, 0o755)

    const abortController = new AbortController()
    const startedAt = Date.now()
    const runPromise = runAgyCliAdapter(
      {
        provider: 'agy-ultra',
        payloads: { eventFilePath: runPath },
        artifacts: { resultPath, statusPath, logPath },
      },
      {
        binaryPath: fakeAgyPath,
        model: 'gemini-4-neon',
        effort: 'xhigh',
        adcAuth: false,
        prompt: 'Cancel during wait',
      },
      {
        abortSignal: abortController.signal,
        uploadArtifacts: async (artifacts) => artifacts,
        publishTelemetry: async (snapshot) => {
          if (snapshot.quota?.limitId === 'agy-subscription' && !abortController.signal.aborted) {
            abortController.abort('SIGTERM')
          }
        },
        env: { PATH: process.env.PATH, HOME: join(dir, 'home') },
      },
    )

    await expect(runPromise).rejects.toThrow('agy-cli cancelled while waiting for subscription quota reset')
    expect(Date.now() - startedAt).toBeLessThan(5_000)
    expect((await readFile(spawnCountPath, 'utf8')).trim().split('\n')).toHaveLength(1)
    expect(existsSync(resultPath)).toBe(false)

    const events = (await readFile(logPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { event?: Record<string, unknown> })
      .map((entry) => entry.event)
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'quota_reset_wait_queued',
        threadId: 'conv-abort-wait',
        resetText: '53m28s',
      }),
    )
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'quota_reset_wait_cancelled',
        threadId: 'conv-abort-wait',
        reason: 'aborted',
      }),
    )
    const status = JSON.parse(await readFile(statusPath, 'utf8'))
    expect(status).toMatchObject({
      status: 'cancelled',
      exitCode: 130,
      threadId: 'conv-abort-wait',
    })
  })

  it('never retries a second subscription-quota failure after one bounded recovery', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agents-agy-quota-second-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const runPath = join(dir, 'run.json')
    const statusPath = join(dir, 'status.json')
    const logPath = join(dir, 'runner.log')
    const spawnCountPath = join(dir, 'spawns.txt')
    const fakeAgyPath = join(dir, 'fake-agy-quota-second')

    await writeFile(runPath, JSON.stringify({ implementation: { text: 'Second quota failure' } }))
    await writeFile(
      fakeAgyPath,
      `#!/usr/bin/env bun
import { appendFileSync } from 'node:fs'
const isResume = process.argv.includes('--resume')
appendFileSync(${JSON.stringify(spawnCountPath)}, (isResume ? 'resume' : 'first') + '\\n')
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-twice' }))
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-twice', status: 'ERROR', response: '', error: isResume ? 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 53m28s.' : 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 53m57s.' } }))
process.exit(1)
`,
      'utf8',
    )
    await chmod(fakeAgyPath, 0o755)

    const waitSpy = vi.fn(async () => {})
    await expect(
      runAgyCliAdapter(
        {
          provider: 'agy-ultra',
          payloads: { eventFilePath: runPath },
          artifacts: { statusPath, logPath },
        },
        { binaryPath: fakeAgyPath, model: 'gemini-4-neon', effort: 'xhigh', adcAuth: false },
        {
          waitForQuotaReset: waitSpy,
          uploadArtifacts: async (artifacts) => artifacts,
          env: { PATH: process.env.PATH, HOME: join(dir, 'home') },
        },
      ),
    ).rejects.toThrow('Resets in 53m28s.')

    expect(waitSpy).toHaveBeenCalledTimes(1)
    expect((await readFile(spawnCountPath, 'utf8')).trim().split('\n')).toEqual(['first', 'resume'])

    const events = (await readFile(logPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { event?: Record<string, unknown> })
      .map((entry) => entry.event)
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'quota_reset_wait_skipped',
        threadId: 'conv-twice',
        turnId: 'turn-2',
        reason: 'quota_retry_limit_reached',
      }),
    )

    const status = JSON.parse(await readFile(statusPath, 'utf8'))
    expect(status).toMatchObject({
      status: 'failed',
      exitCode: 1,
      threadId: 'conv-twice',
      error: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 53m28s.',
    })
  })

  it.each([
    {
      name: 'explicit adcAuth: true',
      adapter: { adcAuth: true as const },
      env: { GOOGLE_APPLICATION_CREDENTIALS_JSON: JSON.stringify({ type: 'service_account', project_id: 'p' }) },
      lines: [
        JSON.stringify({ event: 'init', conversation_id: 'conv-adc' }),
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'conv-adc',
            status: 'ERROR',
            error: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 5m.',
          },
        }),
      ],
      exitCode: 1,
      expectedSkipReason: 'adc_auth_enabled',
    },
    {
      name: 'reset exceeding 60 minutes',
      adapter: { adcAuth: false as const },
      lines: [
        JSON.stringify({ event: 'init', conversation_id: 'conv-long' }),
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'conv-long',
            status: 'ERROR',
            error:
              'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 60m1s.',
          },
        }),
      ],
      exitCode: 1,
      expectedSkipReason: 'reset_exceeds_max',
    },
    {
      name: 'missing reset duration',
      adapter: { adcAuth: false as const },
      lines: [
        JSON.stringify({ event: 'init', conversation_id: 'conv-no-reset' }),
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'conv-no-reset',
            status: 'ERROR',
            error: 'Individual quota reached. Please upgrade your subscription to increase your limits.',
          },
        }),
      ],
      exitCode: 1,
      expectedSkipReason: 'invalid_or_missing_reset',
    },
    {
      name: 'unsupported reset unit',
      adapter: { adcAuth: false as const },
      lines: [
        JSON.stringify({ event: 'init', conversation_id: 'conv-day' }),
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'conv-day',
            status: 'ERROR',
            error: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1d.',
          },
        }),
      ],
      exitCode: 1,
      expectedSkipReason: 'invalid_or_missing_reset',
    },
    {
      name: 'missing owned conversation ID on result',
      adapter: { adcAuth: false as const },
      lines: [
        JSON.stringify({ event: 'init', conversation_id: 'conv-init-only' }),
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: '',
            status: 'ERROR',
            error: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 5m.',
          },
        }),
      ],
      exitCode: 1,
      expectedSkipReason: 'missing_owned_thread',
    },
    {
      name: 'mismatched conversation ID between init and result',
      adapter: { adcAuth: false as const },
      lines: [
        JSON.stringify({ event: 'init', conversation_id: 'conv-a' }),
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'conv-b',
            status: 'ERROR',
            error: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 5m.',
          },
        }),
      ],
      exitCode: 1,
      expectedSkipReason: 'thread_id_mismatch',
    },
    {
      name: 'mismatched conversation ID against configured adapter.threadId',
      adapter: { adcAuth: false as const, threadId: 'conv-expected' },
      lines: [
        JSON.stringify({ event: 'init', conversation_id: 'conv-other' }),
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'conv-other',
            status: 'ERROR',
            error: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 5m.',
          },
        }),
      ],
      exitCode: 1,
      expectedSkipReason: 'thread_id_mismatch',
    },
    {
      name: 'invalid flag-like conversation ID',
      adapter: { adcAuth: false as const },
      lines: [
        JSON.stringify({ event: 'init', conversation_id: '--model=paid' }),
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: '--model=paid',
            status: 'ERROR',
            error: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 5m.',
          },
        }),
      ],
      exitCode: 1,
      expectedSkipReason: 'invalid_owned_thread',
    },
    {
      name: 'session never emitted init or step_update',
      adapter: { adcAuth: false as const },
      lines: [
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'conv-unstarted',
            status: 'ERROR',
            error: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 5m.',
          },
        }),
      ],
      exitCode: 1,
      expectedSkipReason: 'session_not_started',
    },
    {
      name: 'unfinished active tool step before quota error (prevents replaying external effects)',
      adapter: { adcAuth: false as const },
      lines: [
        JSON.stringify({ event: 'init', conversation_id: 'conv-inflight' }),
        JSON.stringify({
          event: 'step_update',
          step_update: {
            conversation_id: 'conv-inflight',
            step_index: 1,
            state: 'ACTIVE',
            step_type: 'tool',
            tool_name: 'run_command',
            tool_info: { name: 'run_command', parameters: { CommandLine: 'gh pr create' } },
          },
        }),
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'conv-inflight',
            status: 'ERROR',
            error: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 5m.',
          },
        }),
      ],
      exitCode: 1,
      expectedSkipReason: 'unfinished_tool_steps',
    },
    {
      name: 'print_timeout exit code 3',
      adapter: { adcAuth: false as const },
      lines: [
        JSON.stringify({ event: 'init', conversation_id: 'conv-timeout' }),
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'conv-timeout',
            status: 'ERROR',
            finished_reason: 'print_timeout',
            error: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 5m.',
          },
        }),
      ],
      exitCode: 3,
      expectedSkipReason: 'non_recoverable_exit',
    },
    {
      name: 'naked 429 error on terminal result',
      adapter: { adcAuth: false as const },
      lines: [
        JSON.stringify({ event: 'init', conversation_id: 'conv-429' }),
        JSON.stringify({
          event: 'result',
          result: { conversation_id: 'conv-429', status: 'ERROR', error: 'HTTP 429 Too Many Requests' },
        }),
      ],
      exitCode: 1,
      expectedSkipReason: null,
    },
    {
      name: 'quota text only in plain stdout and tool output without terminal quota result',
      adapter: { adcAuth: false as const },
      lines: [
        JSON.stringify({ event: 'init', conversation_id: 'conv-stdout' }),
        'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 5m.',
        JSON.stringify({
          event: 'step_update',
          step_update: {
            conversation_id: 'conv-stdout',
            step_index: 1,
            state: 'ERROR',
            step_type: 'tool',
            tool_name: 'run_command',
            tool_info: {
              name: 'run_command',
              parameters: { CommandLine: 'echo quota' },
              output:
                'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 5m.',
              error:
                'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 5m.',
            },
          },
        }),
        JSON.stringify({
          event: 'result',
          result: { conversation_id: 'conv-stdout', status: 'ERROR', error: 'command failed' },
        }),
      ],
      exitCode: 1,
      expectedSkipReason: null,
    },
  ])(
    'fails closed without waiting or retrying on $name',
    async ({ adapter, env, lines, exitCode, expectedSkipReason }) => {
      const dir = await mkdtemp(join(tmpdir(), 'agents-agy-quota-reject-'))
      onTestFinished(() => rm(dir, { recursive: true, force: true }))
      const runPath = join(dir, 'run.json')
      const statusPath = join(dir, 'status.json')
      const logPath = join(dir, 'runner.log')
      const spawnCountPath = join(dir, 'spawns.txt')
      const fakeAgyPath = join(dir, 'fake-agy-reject')

      await writeFile(runPath, JSON.stringify({ implementation: { text: 'Reject test' } }))
      await writeFile(
        fakeAgyPath,
        `#!/usr/bin/env bun
import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(spawnCountPath)}, '1\\n')
for (const line of ${JSON.stringify(lines)}) console.log(line)
process.exit(${exitCode})
`,
        'utf8',
      )
      await chmod(fakeAgyPath, 0o755)

      const waitSpy = vi.fn(async () => {})
      await expect(
        runAgyCliAdapter(
          {
            provider: 'agy-ultra',
            payloads: { eventFilePath: runPath },
            artifacts: { statusPath, logPath },
          },
          { binaryPath: fakeAgyPath, model: 'gemini-4-neon', effort: 'xhigh', prompt: 'Reject test', ...adapter },
          {
            waitForQuotaReset: waitSpy,
            uploadArtifacts: async (artifacts) => artifacts,
            env: { PATH: process.env.PATH, HOME: join(dir, 'home'), ...env },
          },
        ),
      ).rejects.toThrow()

      expect(waitSpy).not.toHaveBeenCalled()
      expect((await readFile(spawnCountPath, 'utf8')).trim().split('\n')).toHaveLength(1)

      const events = (await readFile(logPath, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { event?: Record<string, unknown> })
        .map((entry) => entry.event)
      expect(events.some((event) => event?.type === 'quota_reset_wait_queued')).toBe(false)
      if (expectedSkipReason) {
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'quota_reset_wait_skipped',
            reason: expectedSkipReason,
          }),
        )
      } else {
        expect(events.some((event) => event?.type === 'quota_reset_wait_skipped')).toBe(false)
      }

      const status = JSON.parse(await readFile(statusPath, 'utf8'))
      expect(status).toMatchObject({ status: 'failed', exitCode })
    },
  )

  it('prevents steering from retrying before reset, preserves queued directives without duplication, and honors pause/resume', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agents-agy-quota-steering-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const runPath = join(dir, 'run.json')
    const statusPath = join(dir, 'status.json')
    const logPath = join(dir, 'runner.log')
    const invocationsPath = join(dir, 'invocations.jsonl')
    const readyPath = join(dir, 'turn1-ready')
    const finishTurn1Path = join(dir, 'turn1-finish')
    const fakeAgyPath = join(dir, 'fake-agy-quota-steering')

    await writeFile(runPath, JSON.stringify({ implementation: { text: 'Original steering task' } }))
    await writeFile(
      fakeAgyPath,
      `#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
const input = JSON.parse(readFileSync(0, 'utf8').trim()).message.content
const args = process.argv.slice(2)
const isResume = args.includes('--resume')
appendFileSync(${JSON.stringify(invocationsPath)}, JSON.stringify({ args, input }) + '\\n')
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-steer-quota' }))
if (!isResume) {
  writeFileSync(${JSON.stringify(readyPath)}, '')
  while (!existsSync(${JSON.stringify(finishTurn1Path)})) await Bun.sleep(10)
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-steer-quota', status: 'ERROR', response: '', error: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 53m57s.' } }))
  process.exit(1)
}
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-steer-quota', status: 'SUCCESS', response: 'Done with steering' } }))
`,
      'utf8',
    )
    await chmod(fakeAgyPath, 0o755)

    const directives: AgentRunSteeringDirective[] = []
    const enqueue = (directive: SteeringInput) => {
      const entry: AgentRunSteeringDirective = {
        ...directive,
        id: crypto.randomUUID(),
        seq: directives.length + 1,
        createdAt: new Date().toISOString(),
        status: 'queued',
        sender: 'supervisor',
      }
      directives.push(entry)
      return entry
    }
    const transport: SteeringTransport = {
      list: async (after) => structuredClone(directives.filter((entry) => entry.seq > after)),
      ack: async (id, ack) => {
        const entry = directives.find((item) => item.id === id)
        if (!entry) throw new Error('Unknown directive')
        Object.assign(entry, ack)
        return { ...entry }
      },
    }

    let waitStartedResolve: () => void = () => {}
    const waitStarted = new Promise<void>((resolve) => {
      waitStartedResolve = resolve
    })
    let releaseWait: () => void = () => {}
    const waitGate = new Promise<void>((resolve) => {
      releaseWait = resolve
    })
    const waitSpy = vi.fn(async () => {
      waitStartedResolve()
      await waitGate
    })

    const runPromise = runAgyCliAdapter(
      {
        provider: 'agy-ultra',
        payloads: { eventFilePath: runPath },
        artifacts: { statusPath, logPath },
      },
      { binaryPath: fakeAgyPath, model: 'gemini-4-neon', effort: 'xhigh', adcAuth: false },
      {
        steeringTransport: transport,
        steeringPollIntervalMs: 10,
        waitForQuotaReset: waitSpy,
        uploadArtifacts: async (artifacts) => artifacts,
        env: { PATH: process.env.PATH, HOME: join(dir, 'home'), GITHUB_TOKEN: 'ghp_secret_must_stay_literal' },
      },
    )

    const waitUntil = async (predicate: () => boolean, label: string) => {
      const deadline = Date.now() + 3_000
      while (!predicate()) {
        if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`)
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }

    await waitUntil(() => existsSync(readyPath), 'turn 1 start')
    // Directive #1 arrives during turn 1 before quota fails.
    const d1 = enqueue({ mode: 'steer', message: 'Use literal {{env.GITHUB_TOKEN}} check.' })
    await waitUntil(() => d1.status === 'delivered', 'd1 delivered')
    await writeFile(finishTurn1Path, '')

    // Wait must be entered even though d1 is already queued (never retry before reset).
    await waitStarted
    expect(waitSpy).toHaveBeenCalledTimes(1)
    expect((await readFile(invocationsPath, 'utf8')).trim().split('\n')).toHaveLength(1)

    // Directive #2 and pause arrive during the quota reset wait.
    const d2 = enqueue({ mode: 'steer', message: 'Also verify edge case 2.' })
    const pause = enqueue({ mode: 'pause' })
    await waitUntil(() => d2.status === 'delivered' && pause.status === 'applied', 'd2 delivered and pause applied')
    expect((await readFile(invocationsPath, 'utf8')).trim().split('\n')).toHaveLength(1)

    // Releasing the quota reset wait must still hold because pause is active.
    releaseWait()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect((await readFile(invocationsPath, 'utf8')).trim().split('\n')).toHaveLength(1)

    // Resume releases the boundary and launches ONE single resumed turn with both directives.
    const resumeDirective = enqueue({ mode: 'resume' })
    expect(await runPromise).toBe(0)
    expect(resumeDirective.status).toBe('applied')
    expect(d1.status).toBe('applied')
    expect(d2.status).toBe('applied')

    const invocations = (await readFile(invocationsPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { args: string[]; input: string })
    expect(invocations).toHaveLength(2)
    expect(invocations[1].args.slice(-2)).toEqual(['--resume', 'conv-steer-quota'])
    expect(invocations[1].input).toContain('[SUPERVISOR STEERING #1]: Use literal {{env.GITHUB_TOKEN}} check.')
    expect(invocations[1].input).toContain('[SUPERVISOR STEERING #2]: Also verify edge case 2.')
    expect(invocations[1].input).not.toContain('ghp_secret_must_stay_literal')
    expect(invocations[1].input).not.toContain('Original steering task')

    const events = (await readFile(logPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { event?: Record<string, unknown> })
      .map((entry) => entry.event)
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'quota_reset_continuation_started',
        threadId: 'conv-steer-quota',
        steeringDirectives: 2,
      }),
    )
  })

  it('blocks queued steering from launching an early retry on an ineligible quota error (>60m reset)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agents-agy-quota-steer-block-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const runPath = join(dir, 'run.json')
    const statusPath = join(dir, 'status.json')
    const logPath = join(dir, 'runner.log')
    const spawnCountPath = join(dir, 'spawns.txt')
    const readyPath = join(dir, 'ready')
    const finishPath = join(dir, 'finish')
    const fakeAgyPath = join(dir, 'fake-agy-steer-block')

    await writeFile(runPath, JSON.stringify({ implementation: { text: 'Ineligible quota with steering' } }))
    await writeFile(
      fakeAgyPath,
      `#!/usr/bin/env bun
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(spawnCountPath)}, '1\\n')
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-block-steer' }))
writeFileSync(${JSON.stringify(readyPath)}, '')
while (!existsSync(${JSON.stringify(finishPath)})) await Bun.sleep(10)
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-block-steer', status: 'ERROR', response: '', error: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h.' } }))
process.exit(1)
`,
      'utf8',
    )
    await chmod(fakeAgyPath, 0o755)

    const directives: AgentRunSteeringDirective[] = []
    const transport: SteeringTransport = {
      list: async (after) => structuredClone(directives.filter((item) => item.seq > after)),
      ack: async (id, ack) => {
        const target = directives.find((item) => item.id === id)
        if (!target) throw new Error('Unknown directive')
        Object.assign(target, ack)
        return { ...target }
      },
    }

    const waitSpy = vi.fn(async () => {})
    const runPromise = runAgyCliAdapter(
      {
        provider: 'agy-ultra',
        payloads: { eventFilePath: runPath },
        artifacts: { statusPath, logPath },
      },
      { binaryPath: fakeAgyPath, model: 'gemini-4-neon', effort: 'xhigh', adcAuth: false },
      {
        steeringTransport: transport,
        steeringPollIntervalMs: 10,
        waitForQuotaReset: waitSpy,
        uploadArtifacts: async (artifacts) => artifacts,
        env: { PATH: process.env.PATH, HOME: join(dir, 'home') },
      },
    )

    const waitUntil = async (predicate: () => boolean, label: string) => {
      const deadline = Date.now() + 3_000
      while (!predicate()) {
        if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`)
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }

    await waitUntil(() => existsSync(readyPath), 'turn 1 start')
    const entry: AgentRunSteeringDirective = {
      id: crypto.randomUUID(),
      seq: 1,
      mode: 'steer',
      message: 'Keep going right away',
      createdAt: new Date().toISOString(),
      status: 'queued',
      sender: 'supervisor',
    }
    directives.push(entry)
    await waitUntil(() => entry.status === 'delivered', 'steer delivered during turn 1')
    await writeFile(finishPath, '')

    await expect(runPromise).rejects.toThrow('Resets in 2h.')
    expect(waitSpy).not.toHaveBeenCalled()
    expect((await readFile(spawnCountPath, 'utf8')).trim().split('\n')).toHaveLength(1)
    expect(entry.status).toBe('rejected')
  })

  it('never waits or retries when abortSignal expires before a quota terminal result completes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agents-agy-quota-expired-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const runPath = join(dir, 'run.json')
    const statusPath = join(dir, 'status.json')
    const logPath = join(dir, 'runner.log')
    const spawnCountPath = join(dir, 'spawns.txt')
    const readyPath = join(dir, 'ready')
    const fakeAgyPath = join(dir, 'fake-agy-quota-expired')

    await writeFile(runPath, JSON.stringify({ implementation: { text: 'Expired run test' } }))
    await writeFile(
      fakeAgyPath,
      `#!/usr/bin/env bun
import { appendFileSync, writeFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(spawnCountPath)}, '1\\n')
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-expired' }))
process.on('SIGTERM', () => {
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-expired', status: 'ERROR', response: '', error: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 5m.' } }))
  process.exit(1)
})
writeFileSync(${JSON.stringify(readyPath)}, '')
while (true) await Bun.sleep(20)
`,
      'utf8',
    )
    await chmod(fakeAgyPath, 0o755)

    const abortController = new AbortController()
    const waitSpy = vi.fn(async () => {})
    const runPromise = runAgyCliAdapter(
      {
        provider: 'agy-ultra',
        payloads: { eventFilePath: runPath },
        artifacts: { statusPath, logPath },
      },
      { binaryPath: fakeAgyPath, model: 'gemini-4-neon', effort: 'xhigh', adcAuth: false },
      {
        abortSignal: abortController.signal,
        waitForQuotaReset: waitSpy,
        uploadArtifacts: async (artifacts) => artifacts,
        env: { PATH: process.env.PATH, HOME: join(dir, 'home') },
      },
    )

    const deadline = Date.now() + 3_000
    while (!existsSync(readyPath) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(existsSync(readyPath)).toBe(true)
    abortController.abort('SIGTERM')

    await expect(runPromise).rejects.toThrow('agy-cli cancelled')
    expect(waitSpy).not.toHaveBeenCalled()
    expect((await readFile(spawnCountPath, 'utf8')).trim().split('\n')).toHaveLength(1)
    const status = JSON.parse(await readFile(statusPath, 'utf8'))
    expect(status).toMatchObject({ status: 'cancelled', exitCode: 130, threadId: 'conv-expired' })
  })
})
