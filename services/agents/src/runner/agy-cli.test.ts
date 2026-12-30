import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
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
  formatAgyTurnFailureMessage,
  isAgySubscriptionQuotaError,
  isAgyTransientNotFoundError,
  isValidAgyConversationId,
  MAX_AGY_QUOTA_RESET_MS,
  parseAgyCliStructuredError,
  parseAgyRunCommandExitCode,
  parseAgySubscriptionQuotaReset,
  resolveAgyBinaryPath,
  runAgyCliAdapter,
  stageAgyCredentials,
} from './agy-cli'
import { inspectAgyNativeSession } from './agy-session-recovery'
import { createInMemorySessionCheckpointStore, DurableSessionRecoveryError } from './session-recovery'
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

  const quotaError = (reset?: string) =>
    reset === undefined
      ? 'Individual quota reached. Please upgrade your subscription to increase your limits.'
      : `Individual quota reached. Please upgrade your subscription to increase your limits. Resets in ${reset}.`

  const agyInit = (conversationId?: string) =>
    JSON.stringify({ event: 'init', ...(conversationId !== undefined ? { conversation_id: conversationId } : {}) })

  const agyToolStep = (step: Record<string, unknown>) =>
    JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', ...step } })

  const agyResult = (result: Record<string, unknown>, topConversationId?: string) =>
    JSON.stringify({
      event: 'result',
      ...(topConversationId !== undefined ? { conversation_id: topConversationId } : {}),
      result,
    })

  const waitUntil = async (predicate: () => boolean, label: string) => {
    const deadline = Date.now() + 3_000
    while (!predicate()) {
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }

  const createQuotaFixture = async (prefix: string, scriptBody: string, prompt = 'Quota test') => {
    const dir = await mkdtemp(join(tmpdir(), prefix))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const homeDir = join(dir, 'home')
    const workspaceDir = join(dir, 'workspace')
    const runPath = join(dir, 'run.json')
    const resultPath = join(dir, 'result.json')
    const statusPath = join(dir, 'status.json')
    const logPath = join(dir, 'runner.log')
    const invocationsPath = join(dir, 'invocations.jsonl')
    const fakeAgyPath = join(dir, 'fake-agy')
    await mkdir(workspaceDir, { recursive: true })
    await writeFile(runPath, JSON.stringify({ implementation: { text: prompt } }))
    await writeFile(fakeAgyPath, `#!/usr/bin/env bun\n${scriptBody}\n`, 'utf8')
    await chmod(fakeAgyPath, 0o755)
    const readEvents = async () =>
      (await readFile(logPath, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => (JSON.parse(line) as { event?: Record<string, unknown> }).event)
    const readInvocations = async <T = Record<string, unknown>>() =>
      (await readFile(invocationsPath, 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as T)
    return {
      dir,
      homeDir,
      workspaceDir,
      runPath,
      resultPath,
      statusPath,
      logPath,
      invocationsPath,
      fakeAgyPath,
      spec: {
        provider: 'agy-ultra',
        payloads: { eventFilePath: runPath },
        artifacts: { resultPath, statusPath, logPath },
      },
      readEvents,
      readInvocations,
      readStatus: async () => JSON.parse(await readFile(statusPath, 'utf8')) as Record<string, unknown>,
    }
  }

  const createMockSteering = () => {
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
        const target = directives.find((entry) => entry.id === id)
        if (!target) throw new Error('Unknown directive')
        Object.assign(target, ack)
        return { ...target }
      },
    }
    return { directives, enqueue, transport }
  }

  describe('agy-cli subscription quota reset recovery', () => {
    const writeNativeState = async (homeDir: string, conversationId: string, transcriptEntries: unknown[]) => {
      const cliHome = join(homeDir, '.gemini', 'antigravity-cli')
      await mkdir(join(cliHome, 'conversations'), { recursive: true })
      await mkdir(join(cliHome, 'brain', conversationId, '.system_generated', 'logs'), { recursive: true })
      await writeFile(join(cliHome, 'conversations', `${conversationId}.db`), 'SQLite format 3\0mock-db-state')
      await writeFile(
        join(cliHome, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl'),
        `${transcriptEntries.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
      )
    }

    it('parses only explicit finite resets <= 60m and validates conversation IDs strictly', () => {
      expect(parseAgySubscriptionQuotaReset(quotaError('53m57s'))).toEqual({
        resetMs: (53 * 60 + 57) * 1000,
        resetText: '53m57s',
      })
      expect(parseAgySubscriptionQuotaReset(quotaError('53m28s'))).toEqual({
        resetMs: (53 * 60 + 28) * 1000,
        resetText: '53m28s',
      })
      expect(parseAgySubscriptionQuotaReset('Individual quota reached. Resets in 45s.')).toEqual({
        resetMs: 45_000,
        resetText: '45s',
      })
      for (const resetText of ['60m', '1h0m0s', '3600s']) {
        expect(parseAgySubscriptionQuotaReset(quotaError(resetText)), resetText).toEqual({
          resetMs: MAX_AGY_QUOTA_RESET_MS,
          resetText,
        })
      }
      expect(parseAgySubscriptionQuotaReset(quotaError('5m07s'))).toEqual({ resetMs: 307_000, resetText: '5m07s' })

      const rejected = [
        undefined,
        '',
        'Individual quota reached.',
        quotaError(),
        ...[
          '60m1s',
          '1h0m1s',
          '61m',
          '3601s',
          '2h',
          '0s',
          '0m0s',
          '53m60s',
          '1h60m',
          '005m',
          '53m 57s',
          '500ms',
          '1d',
          '-5m',
          '5.5m',
        ].map(quotaError),
        `${quotaError()} Resets at 2026-12-13T16:00:00Z.`,
        `${quotaError('5m')} extra`,
        `${quotaError('5m')}\nmore`,
        `Tool error: ${quotaError('5m')}`,
        'HTTP 429 Too Many Requests',
        'RESOURCE_EXHAUSTED: 429',
        'Quota exceeded. Resets in 5m.',
      ]
      for (const candidate of rejected) {
        expect(parseAgySubscriptionQuotaReset(candidate), String(candidate)).toBeNull()
      }

      expect(isAgySubscriptionQuotaError(quotaError('2h'))).toBe(true)
      expect(isAgySubscriptionQuotaError('HTTP 429 Too Many Requests')).toBe(false)
      expect(isAgySubscriptionQuotaError(`Tool error: ${quotaError('5m')}`)).toBe(false)

      for (const valid of ['c1e4be0c-5f86-4b52-8ae2-e450a8d9ebe9', 'conv-neon-1']) {
        expect(isValidAgyConversationId(valid), valid).toBe(true)
      }
      for (const invalid of [
        '',
        '--model=paid',
        '-r',
        'conv with space',
        'conv\nnewline',
        '../escape',
        'a'.repeat(257),
      ]) {
        expect(isValidAgyConversationId(invalid), invalid).toBe(false)
      }
    })

    it('waits once via real timer and resumes the owned conversation in the same workspace and auth mode', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      onTestFinished(() => {
        vi.useRealTimers()
      })
      vi.setSystemTime(new Date('2026-12-13T15:00:00.000Z'))

      const oauthPayload = JSON.stringify({ token: { refresh_token: 'ultra-personal-seed' } })
      const f = await createQuotaFixture(
        'agents-agy-quota-resume-',
        `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const input = JSON.parse(readFileSync(0, 'utf8').trim()).message.content
const args = process.argv.slice(2)
const isResume = args.includes('--resume')
const oauthPath = join(process.env.HOME ?? '', '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
appendFileSync(process.env.INVOCATIONS_PATH, JSON.stringify({
  args,
  input,
  cwd: process.cwd(),
  adcAuth: process.env.AGY_ADC_AUTH,
  geminiApiKey: process.env.GEMINI_API_KEY,
  googleCreds: process.env.GOOGLE_APPLICATION_CREDENTIALS,
  oauthIntact: existsSync(oauthPath) && readFileSync(oauthPath, 'utf8') === ${JSON.stringify(oauthPayload)},
  workspaceProgressPresent: existsSync(join(process.cwd(), 'turn1-work.txt')),
}) + '\\n')
console.log(${JSON.stringify(agyInit('conv-ultra-53m57s'))})
if (!isResume) {
  writeFileSync(join(process.cwd(), 'turn1-work.txt'), 'kept-in-workspace')
  console.log(${JSON.stringify(agyToolStep({ conversation_id: 'conv-ultra-53m57s', step_index: 1, state: 'ACTIVE', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'echo step1' } } }))})
  console.log(${JSON.stringify(agyToolStep({ conversation_id: 'conv-ultra-53m57s', step_index: 1, state: 'DONE', tool_name: 'run_command', duration_seconds: 0.1, tool_info: { name: 'run_command', parameters: { CommandLine: 'echo step1' }, output: 'Command exited with code 0.\n\nCommand output:\nstep1\n' } }))})
  console.log(${JSON.stringify(agyResult({ conversation_id: 'conv-ultra-53m57s', status: 'ERROR', response: '', error: quotaError('53m57s') }))})
  process.exit(1)
}
console.log(${JSON.stringify(agyToolStep({ conversation_id: 'conv-ultra-53m57s', step_index: 2, state: 'DONE', tool_name: 'run_command', duration_seconds: 0.2, tool_info: { name: 'run_command', parameters: { CommandLine: 'echo step2' }, output: 'Command exited with code 0.\n\nCommand output:\nstep2\n' } }))})
console.log(${JSON.stringify(agyResult({ conversation_id: 'conv-ultra-53m57s', status: 'SUCCESS', response: 'Completed after reset' }))})`,
        'Original long task',
      )
      const oauthDir = join(f.homeDir, '.gemini', 'antigravity-cli')
      const oauthSeedPath = join(oauthDir, 'antigravity-oauth-token')
      await mkdir(oauthDir, { recursive: true })
      await writeFile(oauthSeedPath, oauthPayload, { mode: 0o600 })
      const workspaceAliasDir = join(f.dir, 'workspace-link')
      await symlink(f.workspaceDir, workspaceAliasDir)
      const canonicalWorkspaceDir = await realpath(f.workspaceDir)

      const snapshots: RunnerTelemetry[] = []
      let queuedResolve = () => {}
      const waitQueued = new Promise<void>((resolve) => {
        queuedResolve = resolve
      })
      const expectedWaitMs = (53 * 60 + 57) * 1000 + DEFAULT_AGY_QUOTA_RESET_BUFFER_MS

      const runPromise = runAgyCliAdapter(
        f.spec,
        {
          binaryPath: f.fakeAgyPath,
          cwd: workspaceAliasDir,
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
            HOME: f.homeDir,
            INVOCATIONS_PATH: f.invocationsPath,
            AGENT_RUN_NAME: 'agy-ultra-test-1',
            AGY_ADC_AUTH: 'true',
            GEMINI_API_KEY: 'must-stay-stripped',
            GOOGLE_APPLICATION_CREDENTIALS: '/nonexistent/paid.json',
          },
        },
      )

      await waitQueued
      await vi.advanceTimersByTimeAsync(expectedWaitMs - 1)
      expect(await f.readInvocations()).toHaveLength(1)
      expect(snapshots.some((s) => s.quota?.limitId === 'agy-subscription')).toBe(true)

      await vi.advanceTimersByTimeAsync(1)
      expect(await runPromise).toBe(0)

      const invocations = await f.readInvocations<{
        args: string[]
        input: string
        cwd: string
        adcAuth?: string
        geminiApiKey?: string
        googleCreds?: string
        oauthIntact: boolean
        workspaceProgressPresent: boolean
      }>()
      expect(invocations).toHaveLength(2)
      expect(invocations[0]).toMatchObject({
        cwd: canonicalWorkspaceDir,
        oauthIntact: true,
        workspaceProgressPresent: false,
      })
      expect(invocations[0].args).not.toContain('--resume')
      expect(invocations[1]).toMatchObject({
        cwd: canonicalWorkspaceDir,
        oauthIntact: true,
        workspaceProgressPresent: true,
        args: [...invocations[0].args, '--resume', 'conv-ultra-53m57s'],
      })
      expect(invocations[1].adcAuth).toBeUndefined()
      expect(invocations[1].geminiApiKey).toBeUndefined()
      expect(invocations[1].googleCreds).toBeUndefined()
      expect(invocations[1].input).not.toContain('Original long task')
      expect(invocations[1].input).toContain('do not replay already-completed external actions')
      expect(await readFile(oauthSeedPath, 'utf8')).toBe(oauthPayload)

      const events = await f.readEvents()
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'quota_reset_wait_queued',
          threadId: 'conv-ultra-53m57s',
          turnId: 'turn-1',
          attempt: 1,
          maxAttempts: 1,
          resetText: '53m57s',
          waitMs: expectedWaitMs,
        }),
      )
      expect(events.filter((event) => event?.type === 'quota_reset_continuation_started')).toMatchObject([
        {
          threadId: 'conv-ultra-53m57s',
          previousTurnId: 'turn-1',
          turnId: 'turn-2',
          attempt: 1,
          waitedMs: expectedWaitMs,
          steeringDirectives: 0,
        },
      ])
      expect(JSON.parse(await readFile(f.resultPath, 'utf8'))).toMatchObject({
        threadId: 'conv-ultra-53m57s',
        responseText: 'Completed after reset',
        trajectory: expect.objectContaining({ commandTotal: 2, commandFailed: 0 }),
      })
      expect(await f.readStatus()).toMatchObject({
        status: 'succeeded',
        exitCode: 0,
        threadId: 'conv-ultra-53m57s',
        telemetry: expect.objectContaining({
          state: 'finished',
          quota: expect.objectContaining({
            limitId: 'agy-subscription',
            primary: expect.objectContaining({ usedPercent: 100, windowDurationMins: null }),
          }),
        }),
      })
    })

    it.each([
      {
        error: quotaError('5m'),
        queued: 'quota_reset_wait_queued',
        started: 'quota_reset_continuation_started',
      },
      {
        error: 'NOT_FOUND (code 404): Requested entity was not found.',
        queued: 'transient_error_recovery_queued',
        started: 'transient_error_recovery_started',
      },
    ])('withholds $started when native reconciliation refuses the next turn', async ({ error, queued, started }) => {
      const id = 'conv-quota-native'
      const step = { conversation_id: id, step_index: 11, tool_name: 'schedule' }
      const f = await createQuotaFixture(
        'agents-agy-quota-native-',
        `import { appendFileSync } from 'node:fs'
appendFileSync(process.env.INVOCATIONS_PATH, '1\\n')
console.log(${JSON.stringify(agyInit(id))})
console.log(${JSON.stringify(agyToolStep({ ...step, state: 'ACTIVE' }))})
console.log(${JSON.stringify(agyToolStep({ ...step, state: 'DONE' }))})
console.log(${JSON.stringify(agyResult({ conversation_id: id, status: 'ERROR', error }))})
process.exit(1)`,
      )
      // Transient retries also inspect native state before waiting.
      await writeNativeState(f.homeDir, id, [{ step_index: 0, type: 'GENERIC', status: 'DONE' }])
      const leaveTaskRunning = () =>
        writeNativeState(f.homeDir, id, [
          {
            step_index: step.step_index,
            type: 'GENERIC',
            status: 'RUNNING',
            content: `Tool is running as a background task with task id: ${id}/task-11`,
          },
        ])
      const checkpointStore = createInMemorySessionCheckpointStore()
      const fence = { agentRunUid: 'uid-quota', workspaceUid: 'ws-quota', attemptGeneration: 1 }
      await expect(
        runAgyCliAdapter(
          f.spec,
          { binaryPath: f.fakeAgyPath, model: 'gemini-4-neon', adcAuth: false },
          {
            waitForQuotaReset: leaveTaskRunning,
            transientRetryBackoffMs: 10,
            waitForTransientRetry: leaveTaskRunning,
            recovery: { checkpointStore, fence },
            uploadArtifacts: async (artifacts) => artifacts,
            env: { PATH: process.env.PATH, HOME: f.homeDir, INVOCATIONS_PATH: f.invocationsPath },
          },
        ),
      ).rejects.toMatchObject({ code: 'unresolved_tool_calls' })
      expect((await checkpointStore.load(fence))?.checkpoint).toMatchObject({
        status: 'needs_reconciliation',
        refusalReason: 'unresolved_tool_calls',
      })
      expect(await f.readInvocations()).toHaveLength(1)
      const events = await f.readEvents()
      expect(events).toContainEqual(expect.objectContaining({ type: queued }))
      expect(events).not.toContainEqual(expect.objectContaining({ type: started }))
      expect(events).not.toContainEqual(expect.objectContaining({ type: 'turn_started', turnId: 'turn-2' }))
    })

    it('allows recovery when an existing valid owned adapter.threadId is confirmed by matching terminal result', async () => {
      const f = await createQuotaFixture(
        'agents-agy-quota-owned-resume-',
        `import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(process.env.INVOCATIONS_PATH, JSON.stringify({ args }) + '\\n')
const count = (await Bun.file(process.env.INVOCATIONS_PATH).text()).trim().split('\\n').length
console.log(${JSON.stringify(agyInit())})
console.log(${JSON.stringify(agyToolStep({ conversation_id: 'sub-conv-9', step_index: 1, state: 'DONE', tool_name: 'read_file', subagent_info: { id: 'sub-1' }, tool_info: { name: 'read_file', output: 'ok' } }))})
if (count === 1) {
  console.log(${JSON.stringify(agyResult({ conversation_id: 'conv-existing-owned', status: 'ERROR', error: quotaError('5m') }))})
  process.exit(1)
}
console.log(${JSON.stringify(agyResult({ conversation_id: 'conv-existing-owned', status: 'SUCCESS', response: 'Resumed owned thread' }))})`,
      )
      const waitSpy = vi.fn(async () => {})
      const exitCode = await runAgyCliAdapter(
        f.spec,
        {
          binaryPath: f.fakeAgyPath,
          model: 'gemini-4-neon',
          effort: 'xhigh',
          adcAuth: false,
          threadId: 'conv-existing-owned',
        },
        {
          waitForQuotaReset: waitSpy,
          uploadArtifacts: async (artifacts) => artifacts,
          env: { PATH: process.env.PATH, HOME: f.homeDir, INVOCATIONS_PATH: f.invocationsPath },
        },
      )
      expect(exitCode).toBe(0)
      expect(waitSpy).toHaveBeenCalledTimes(1)
      const invocations = await f.readInvocations<{ args: string[] }>()
      expect(invocations).toHaveLength(2)
      expect(invocations[1].args.slice(-2)).toEqual(['--resume', 'conv-existing-owned'])
    })

    it.each([
      {
        name: 'mid-wait on real 53m28s timer',
        phase: 'during-wait' as const,
        expectedError: 'agy-cli cancelled while waiting for subscription quota reset',
      },
      {
        name: 'during turn 1 before quota result completes',
        phase: 'during-turn' as const,
        expectedError: 'agy-cli cancelled',
      },
    ])('aborts promptly without retrying when cancelled $name', async ({ phase, expectedError }) => {
      const readyPath = join(tmpdir(), `agy-ready-${crypto.randomUUID()}`)
      onTestFinished(() => rm(readyPath, { force: true }))
      const script =
        phase === 'during-wait'
          ? `import { appendFileSync } from 'node:fs'
appendFileSync(process.env.INVOCATIONS_PATH, '1\\n')
console.log(${JSON.stringify(agyInit('conv-abort'))})
console.log(${JSON.stringify(agyResult({ conversation_id: 'conv-abort', status: 'ERROR', error: quotaError('53m28s') }))})
process.exit(1)`
          : `import { appendFileSync, writeFileSync } from 'node:fs'
appendFileSync(process.env.INVOCATIONS_PATH, '1\\n')
console.log(${JSON.stringify(agyInit('conv-abort'))})
process.on('SIGTERM', () => {
  console.log(${JSON.stringify(agyResult({ conversation_id: 'conv-abort', status: 'ERROR', error: quotaError('5m') }))})
  process.exit(1)
})
writeFileSync(${JSON.stringify(readyPath)}, '')
while (true) await Bun.sleep(20)`

      const f = await createQuotaFixture('agents-agy-quota-abort-', script)
      const abortController = new AbortController()
      const waitSpy = phase === 'during-turn' ? vi.fn(async () => {}) : undefined
      const startedAt = Date.now()
      const runPromise = runAgyCliAdapter(
        f.spec,
        { binaryPath: f.fakeAgyPath, model: 'gemini-4-neon', effort: 'xhigh', adcAuth: false },
        {
          abortSignal: abortController.signal,
          waitForQuotaReset: waitSpy,
          uploadArtifacts: async (artifacts) => artifacts,
          publishTelemetry: async (snapshot) => {
            if (
              phase === 'during-wait' &&
              snapshot.quota?.limitId === 'agy-subscription' &&
              !abortController.signal.aborted
            ) {
              abortController.abort('SIGTERM')
            }
          },
          env: { PATH: process.env.PATH, HOME: f.homeDir, INVOCATIONS_PATH: f.invocationsPath },
        },
      )

      if (phase === 'during-turn') {
        await waitUntil(() => existsSync(readyPath), 'turn 1 ready')
        abortController.abort('SIGTERM')
      }

      await expect(runPromise).rejects.toThrow(expectedError)
      expect(Date.now() - startedAt).toBeLessThan(5_000)
      expect(await f.readInvocations()).toHaveLength(1)
      expect(existsSync(f.resultPath)).toBe(false)
      if (waitSpy) expect(waitSpy).not.toHaveBeenCalled()
      if (phase === 'during-wait') {
        expect(await f.readEvents()).toContainEqual(
          expect.objectContaining({ type: 'quota_reset_wait_cancelled', threadId: 'conv-abort', reason: 'aborted' }),
        )
      }
      expect(await f.readStatus()).toMatchObject({ status: 'cancelled', exitCode: 130, threadId: 'conv-abort' })
    })

    it.each([true, false])('caps quota recovery at one retry with resume init=%s', async (resumeInit) => {
      const f = await createQuotaFixture(
        'agents-agy-quota-second-',
        `import { appendFileSync } from 'node:fs'
const isResume = process.argv.includes('--resume')
appendFileSync(process.env.INVOCATIONS_PATH, JSON.stringify({ isResume }) + '\\n')
if (!isResume || ${resumeInit}) console.log(${JSON.stringify(agyInit('conv-twice'))})
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-twice', status: 'ERROR', error: isResume ? ${JSON.stringify(quotaError('53m28s'))} : ${JSON.stringify(quotaError('53m57s'))} } }))
process.exit(1)`,
      )
      const waitSpy = vi.fn(async () => {})
      await expect(
        runAgyCliAdapter(
          f.spec,
          { binaryPath: f.fakeAgyPath, model: 'gemini-4-neon', effort: 'xhigh', adcAuth: false },
          {
            waitForQuotaReset: waitSpy,
            uploadArtifacts: async (artifacts) => artifacts,
            env: { PATH: process.env.PATH, HOME: f.homeDir, INVOCATIONS_PATH: f.invocationsPath },
          },
        ),
      ).rejects.toThrow('Resets in 53m28s.')

      expect(waitSpy).toHaveBeenCalledTimes(1)
      expect(await f.readInvocations()).toEqual([{ isResume: false }, { isResume: true }])
      const events = await f.readEvents()
      const starts = events.filter((event) => event?.type === 'quota_reset_continuation_started')
      expect(starts).toHaveLength(resumeInit ? 1 : 0)
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'quota_reset_wait_skipped',
          threadId: 'conv-twice',
          turnId: 'turn-2',
          reason: 'quota_retry_limit_reached',
        }),
      )
      expect(await f.readStatus()).toMatchObject({
        status: 'failed',
        exitCode: 1,
        threadId: 'conv-twice',
        error: quotaError('53m28s'),
      })
    })

    it.each([
      {
        name: 'explicit adcAuth: true',
        adapter: { adcAuth: true as const },
        env: { GOOGLE_APPLICATION_CREDENTIALS_JSON: JSON.stringify({ type: 'service_account', project_id: 'p' }) },
        lines: [
          agyInit('conv-adc'),
          agyResult({ conversation_id: 'conv-adc', status: 'ERROR', error: quotaError('5m') }),
        ],
        exitCode: 1,
        expectedSkipReason: 'adc_auth_enabled',
      },
      {
        name: 'reset exceeding 60 minutes',
        lines: [
          agyInit('conv-long'),
          agyResult({ conversation_id: 'conv-long', status: 'ERROR', error: quotaError('60m1s') }),
        ],
        expectedSkipReason: 'reset_exceeds_max',
      },
      {
        name: 'missing reset duration',
        lines: [
          agyInit('conv-no-reset'),
          agyResult({ conversation_id: 'conv-no-reset', status: 'ERROR', error: quotaError() }),
        ],
        expectedSkipReason: 'invalid_or_missing_reset',
      },
      {
        name: 'unsupported reset unit',
        lines: [
          agyInit('conv-day'),
          agyResult({ conversation_id: 'conv-day', status: 'ERROR', error: quotaError('1d') }),
        ],
        expectedSkipReason: 'invalid_or_missing_reset',
      },
      {
        name: 'missing primary ID before terminal result (init omitted conversation_id)',
        lines: [
          agyInit(),
          agyResult({ conversation_id: 'conv-result-only', status: 'ERROR', error: quotaError('5m') }),
        ],
        expectedSkipReason: 'missing_owned_thread',
      },
      {
        name: 'subagent-only step_update with init missing primary ID',
        lines: [
          agyInit(),
          agyToolStep({
            conversation_id: 'sub-conv-1',
            step_index: 1,
            state: 'DONE',
            tool_name: 'read_file',
            subagent_info: { id: 'sub-1' },
            tool_info: { name: 'read_file', output: 'ok' },
          }),
          agyResult({ conversation_id: 'conv-result-only', status: 'ERROR', error: quotaError('5m') }),
        ],
        expectedSkipReason: 'missing_owned_thread',
      },
      {
        name: 'subagent-only step_update without init and matching subagent result ID',
        lines: [
          agyToolStep({
            conversation_id: 'sub-conv-only',
            step_index: 1,
            state: 'DONE',
            tool_name: 'read_file',
            subagent_info: { id: 'sub-1' },
            tool_info: { name: 'read_file', output: 'ok' },
          }),
          agyResult({ conversation_id: 'sub-conv-only', status: 'ERROR', error: quotaError('5m') }),
        ],
        expectedSkipReason: 'missing_owned_thread',
      },
      {
        name: 'missing conversation ID on terminal result',
        lines: [
          agyInit('conv-init-only'),
          agyResult({ conversation_id: '', status: 'ERROR', error: quotaError('5m') }),
        ],
        expectedSkipReason: 'missing_owned_thread',
      },
      {
        name: 'mismatched conversation ID between init and result',
        lines: [agyInit('conv-a'), agyResult({ conversation_id: 'conv-b', status: 'ERROR', error: quotaError('5m') })],
        expectedSkipReason: 'thread_id_mismatch',
      },
      {
        name: 'mismatched conversation ID against adapter.threadId',
        adapter: { adcAuth: false as const, threadId: 'conv-expected' },
        lines: [
          agyInit('conv-other'),
          agyResult({ conversation_id: 'conv-other', status: 'ERROR', error: quotaError('5m') }),
        ],
        expectedSkipReason: 'thread_id_mismatch',
      },
      {
        name: 'adapter.threadId with init missing ID and mismatched result ID',
        adapter: { adcAuth: false as const, threadId: 'conv-expected' },
        lines: [agyInit(), agyResult({ conversation_id: 'conv-other', status: 'ERROR', error: quotaError('5m') })],
        expectedSkipReason: 'thread_id_mismatch',
      },
      {
        name: 'invalid flag-like conversation ID',
        lines: [
          agyInit('--model=paid'),
          agyResult({ conversation_id: '--model=paid', status: 'ERROR', error: quotaError('5m') }),
        ],
        expectedSkipReason: 'invalid_owned_thread',
      },
      {
        name: 'session never emitted init or step_update',
        lines: [agyResult({ conversation_id: 'conv-unstarted', status: 'ERROR', error: quotaError('5m') })],
        expectedSkipReason: 'session_not_started',
      },
      {
        name: 'unfinished active tool step before quota error',
        lines: [
          agyInit('conv-inflight'),
          agyToolStep({
            conversation_id: 'conv-inflight',
            step_index: 1,
            state: 'ACTIVE',
            tool_name: 'run_command',
            tool_info: { name: 'run_command', parameters: { CommandLine: 'gh pr create' } },
          }),
          agyResult({ conversation_id: 'conv-inflight', status: 'ERROR', error: quotaError('5m') }),
        ],
        expectedSkipReason: 'unfinished_tool_steps',
      },
      {
        name: 'print_timeout exit code 3',
        lines: [
          agyInit('conv-timeout'),
          agyResult({
            conversation_id: 'conv-timeout',
            status: 'ERROR',
            finished_reason: 'print_timeout',
            error: quotaError('5m'),
          }),
        ],
        exitCode: 3,
        expectedSkipReason: 'non_recoverable_exit',
      },
      {
        name: 'naked 429 error on terminal result',
        lines: [
          agyInit('conv-429'),
          agyResult({ conversation_id: 'conv-429', status: 'ERROR', error: 'HTTP 429 Too Many Requests' }),
        ],
        expectedSkipReason: null,
      },
      {
        name: 'quota text only in plain stdout and tool output/error',
        lines: [
          agyInit('conv-stdout'),
          quotaError('5m'),
          agyToolStep({
            conversation_id: 'conv-stdout',
            step_index: 1,
            state: 'ERROR',
            tool_name: 'run_command',
            tool_info: {
              name: 'run_command',
              parameters: { CommandLine: 'echo quota' },
              output: quotaError('5m'),
              error: quotaError('5m'),
            },
          }),
          agyResult({ conversation_id: 'conv-stdout', status: 'ERROR', error: 'command failed' }),
        ],
        expectedSkipReason: null,
      },
    ])(
      'fails closed without waiting or retrying on $name',
      async ({ adapter, env, lines, exitCode = 1, expectedSkipReason }) => {
        const f = await createQuotaFixture(
          'agents-agy-quota-reject-',
          `import { appendFileSync } from 'node:fs'
appendFileSync(process.env.INVOCATIONS_PATH, '1\\n')
for (const line of ${JSON.stringify(lines)}) console.log(line)
process.exit(${exitCode})`,
        )
        const waitSpy = vi.fn(async () => {})
        await expect(
          runAgyCliAdapter(
            f.spec,
            { binaryPath: f.fakeAgyPath, model: 'gemini-4-neon', effort: 'xhigh', adcAuth: false, ...adapter },
            {
              waitForQuotaReset: waitSpy,
              uploadArtifacts: async (artifacts) => artifacts,
              env: { PATH: process.env.PATH, HOME: f.homeDir, INVOCATIONS_PATH: f.invocationsPath, ...env },
            },
          ),
        ).rejects.toThrow()

        expect(waitSpy).not.toHaveBeenCalled()
        expect(await f.readInvocations()).toHaveLength(1)
        const events = await f.readEvents()
        expect(events.some((event) => event?.type === 'quota_reset_wait_queued')).toBe(false)
        if (expectedSkipReason) {
          expect(events).toContainEqual(
            expect.objectContaining({ type: 'quota_reset_wait_skipped', reason: expectedSkipReason }),
          )
        } else {
          expect(events.some((event) => event?.type === 'quota_reset_wait_skipped')).toBe(false)
        }
        expect(await f.readStatus()).toMatchObject({ status: 'failed', exitCode })
      },
    )

    it('prevents steering from retrying before reset, preserves directives across wait/pause, and blocks ineligible steering retries', async () => {
      // 1. Eligible quota error + directives before/during wait + pause/resume gate.
      const f = await createQuotaFixture(
        'agents-agy-quota-steering-',
        `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
const input = JSON.parse(readFileSync(0, 'utf8').trim()).message.content
const args = process.argv.slice(2)
appendFileSync(process.env.INVOCATIONS_PATH, JSON.stringify({ args, input }) + '\\n')
console.log(${JSON.stringify(agyInit('conv-steer-quota'))})
if (!args.includes('--resume')) {
  writeFileSync(process.env.READY_PATH, '')
  while (!existsSync(process.env.FINISH_PATH)) await Bun.sleep(10)
  console.log(${JSON.stringify(agyResult({ conversation_id: 'conv-steer-quota', status: 'ERROR', error: quotaError('53m57s') }))})
  process.exit(1)
}
console.log(${JSON.stringify(agyResult({ conversation_id: 'conv-steer-quota', status: 'SUCCESS', response: 'Done with steering' }))})`,
        'Original steering task',
      )
      const readyPath = join(f.dir, 'ready')
      const finishPath = join(f.dir, 'finish')
      const steering = createMockSteering()
      let waitStartedResolve = () => {}
      const waitStarted = new Promise<void>((resolve) => {
        waitStartedResolve = resolve
      })
      let releaseWait = () => {}
      const waitGate = new Promise<void>((resolve) => {
        releaseWait = resolve
      })
      const waitSpy = vi.fn(async () => {
        waitStartedResolve()
        await waitGate
      })

      const runPromise = runAgyCliAdapter(
        f.spec,
        { binaryPath: f.fakeAgyPath, model: 'gemini-4-neon', effort: 'xhigh', adcAuth: false },
        {
          steeringTransport: steering.transport,
          steeringPollIntervalMs: 10,
          waitForQuotaReset: waitSpy,
          uploadArtifacts: async (artifacts) => artifacts,
          env: {
            PATH: process.env.PATH,
            HOME: f.homeDir,
            INVOCATIONS_PATH: f.invocationsPath,
            READY_PATH: readyPath,
            FINISH_PATH: finishPath,
            GITHUB_TOKEN: 'ghp_secret_must_stay_literal',
          },
        },
      )

      await waitUntil(() => existsSync(readyPath), 'turn 1 start')
      const d1 = steering.enqueue({ mode: 'steer', message: 'Use literal {{env.GITHUB_TOKEN}} check.' })
      await waitUntil(() => d1.status === 'delivered', 'd1 delivered')
      await writeFile(finishPath, '')

      await waitStarted
      expect(waitSpy).toHaveBeenCalledTimes(1)
      expect(await f.readInvocations()).toHaveLength(1)

      const d2 = steering.enqueue({ mode: 'steer', message: 'Also verify edge case 2.' })
      const pause = steering.enqueue({ mode: 'pause' })
      await waitUntil(() => d2.status === 'delivered' && pause.status === 'applied', 'd2 and pause')
      expect(await f.readInvocations()).toHaveLength(1)

      releaseWait()
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(await f.readInvocations()).toHaveLength(1)

      const resumeDirective = steering.enqueue({ mode: 'resume' })
      expect(await runPromise).toBe(0)
      expect([d1.status, d2.status, resumeDirective.status]).toEqual(['applied', 'applied', 'applied'])

      const invocations = await f.readInvocations<{ args: string[]; input: string }>()
      expect(invocations).toHaveLength(2)
      expect(invocations[1].args.slice(-2)).toEqual(['--resume', 'conv-steer-quota'])
      expect(invocations[1].input).toContain('[SUPERVISOR STEERING #1]: Use literal {{env.GITHUB_TOKEN}} check.')
      expect(invocations[1].input).toContain('[SUPERVISOR STEERING #2]: Also verify edge case 2.')
      expect(invocations[1].input).not.toContain('ghp_secret_must_stay_literal')
      expect(invocations[1].input).not.toContain('Original steering task')
      expect(await f.readEvents()).toContainEqual(
        expect.objectContaining({
          type: 'quota_reset_continuation_started',
          threadId: 'conv-steer-quota',
          steeringDirectives: 2,
        }),
      )

      // 2. Ineligible quota error (>60m reset) with queued steering must reject directive and never retry.
      const blocked = await createQuotaFixture(
        'agents-agy-quota-steer-block-',
        `import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
appendFileSync(process.env.INVOCATIONS_PATH, '1\\n')
console.log(${JSON.stringify(agyInit('conv-block-steer'))})
writeFileSync(process.env.READY_PATH, '')
while (!existsSync(process.env.FINISH_PATH)) await Bun.sleep(10)
console.log(${JSON.stringify(agyResult({ conversation_id: 'conv-block-steer', status: 'ERROR', error: quotaError('2h') }))})
process.exit(1)`,
      )
      const blockedReady = join(blocked.dir, 'ready')
      const blockedFinish = join(blocked.dir, 'finish')
      const blockedSteering = createMockSteering()
      const blockedWaitSpy = vi.fn(async () => {})
      const blockedPromise = runAgyCliAdapter(
        blocked.spec,
        { binaryPath: blocked.fakeAgyPath, model: 'gemini-4-neon', effort: 'xhigh', adcAuth: false },
        {
          steeringTransport: blockedSteering.transport,
          steeringPollIntervalMs: 10,
          waitForQuotaReset: blockedWaitSpy,
          uploadArtifacts: async (artifacts) => artifacts,
          env: {
            PATH: process.env.PATH,
            HOME: blocked.homeDir,
            INVOCATIONS_PATH: blocked.invocationsPath,
            READY_PATH: blockedReady,
            FINISH_PATH: blockedFinish,
          },
        },
      )

      await waitUntil(() => existsSync(blockedReady), 'blocked turn 1 start')
      const blockedDir = blockedSteering.enqueue({ mode: 'steer', message: 'Keep going right away' })
      await waitUntil(() => blockedDir.status === 'delivered', 'blocked steer delivered')
      await writeFile(blockedFinish, '')

      await expect(blockedPromise).rejects.toThrow('Resets in 2h.')
      expect(blockedWaitSpy).not.toHaveBeenCalled()
      expect(await blocked.readInvocations()).toHaveLength(1)
      expect(blockedDir.status).toBe('rejected')
    })

    it('recovers from agy v1.5.18 exit code 3 subscription quota errors (jjw85/sbqd5 regression)', async () => {
      const f = await createQuotaFixture(
        'agents-agy-quota-exit3-',
        `import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(process.env.INVOCATIONS_PATH, JSON.stringify({ args }) + '\\n')
console.log(${JSON.stringify(agyInit('conv-exit3-quota'))})
if (!args.includes('--resume')) {
  console.error('AGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 53m57s.","status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http","retryable":true,"error_id":"809a4775-192"}')
  console.log(${JSON.stringify(agyResult({ conversation_id: 'conv-exit3-quota', status: 'ERROR', error: quotaError('53m57s') }))})
  process.exit(3)
}
console.log(${JSON.stringify(agyResult({ conversation_id: 'conv-exit3-quota', status: 'SUCCESS', response: 'Resumed after exit 3 quota' }))})`,
      )
      const waitSpy = vi.fn(async () => {})
      const exitCode = await runAgyCliAdapter(
        f.spec,
        { binaryPath: f.fakeAgyPath, model: 'gemini-4-neon', effort: 'xhigh', adcAuth: false },
        {
          waitForQuotaReset: waitSpy,
          uploadArtifacts: async (artifacts) => artifacts,
          env: { PATH: process.env.PATH, HOME: f.homeDir, INVOCATIONS_PATH: f.invocationsPath },
        },
      )
      expect(exitCode).toBe(0)
      expect(waitSpy).toHaveBeenCalledTimes(1)
      const invocations = await f.readInvocations<{ args: string[] }>()
      expect(invocations).toHaveLength(2)
      expect(invocations[1].args.slice(-2)).toEqual(['--resume', 'conv-exit3-quota'])
    })

    describe('mid-session NOT_FOUND (404) & checkout failure recovery', () => {
      it('parses structured AGY_ERROR lines and detects mid-session NOT_FOUND 404 accurately', () => {
        const parsed = parseAgyCliStructuredError(
          'AGY_ERROR: {"short_error":"NOT_FOUND (code 404): Requested entity was not found.","status":"NOT_FOUND","error_code":404,"code_kind":"http","retryable":false,"error_id":"8652ab07-78"}',
        )
        expect(parsed).toEqual({
          shortError: 'NOT_FOUND (code 404): Requested entity was not found.',
          status: 'NOT_FOUND',
          errorCode: 404,
          codeKind: 'http',
          retryable: false,
          errorId: '8652ab07-78',
        })
        expect(isAgyTransientNotFoundError('NOT_FOUND (code 404): Requested entity was not found.', parsed!)).toBe(true)
        expect(
          isAgyTransientNotFoundError(
            'NOT_FOUND (code 404): Requested entity was not found. (response may be truncated)',
          ),
        ).toBe(true)
        expect(isAgyTransientNotFoundError('conversation "abc" not found')).toBe(false)
        expect(parseAgyCliStructuredError('plain stderr line')).toBeNull()
      })

      it.each([
        { name: 'bkdmq-style exit code 3', exitCode: 3, suffix: '' },
        { name: '7k56g-style exit code 1 truncated', exitCode: 1, suffix: ' (response may be truncated)' },
      ])(
        'recovers mid-session NOT_FOUND 404 safely via --resume while preserving workspace edits and checkpoints ($name)',
        async ({ exitCode: failExitCode, suffix }) => {
          const convId = `conv-notfound-${failExitCode}`
          const f = await createQuotaFixture(
            `agents-agy-notfound-${failExitCode}-`,
            `import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const input = JSON.parse(readFileSync(0, 'utf8').trim()).message.content
const args = process.argv.slice(2)
const isResume = args.includes('--resume')
appendFileSync(process.env.INVOCATIONS_PATH, JSON.stringify({
  args,
  input,
  preservedEdit: existsSync(join(process.cwd(), 'wip-change.txt')) ? readFileSync(join(process.cwd(), 'wip-change.txt'), 'utf8') : null,
}) + '\\n')
console.log(${JSON.stringify(agyInit(convId))})
const cliHome = join(process.env.HOME ?? '', '.gemini', 'antigravity-cli')
mkdirSync(join(cliHome, 'conversations'), { recursive: true })
mkdirSync(join(cliHome, 'brain', ${JSON.stringify(convId)}, '.system_generated', 'logs'), { recursive: true })
writeFileSync(join(cliHome, 'conversations', ${JSON.stringify(`${convId}.db`)}), 'SQLite format 3\\0ok')
if (!isResume) {
  writeFileSync(join(process.cwd(), 'wip-change.txt'), 'preserved-edit-v1')
  writeFileSync(
    join(cliHome, 'brain', ${JSON.stringify(convId)}, '.system_generated', 'logs', 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command' }] }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: ${convId}/task-2' }),
      JSON.stringify({ step_index: 3, type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'Task id "${convId}/task-2" finished with result:\\nCommand exited with code 0.' }),
    ].join('\\n') + '\\n',
  )
  console.log(${JSON.stringify(agyToolStep({ conversation_id: convId, step_index: 2, state: 'DONE', tool_name: 'run_command', tool_info: { name: 'run_command', output: 'Command exited with code 0.\\n\\nCommand output:\\nok\\n' } }))})
  console.error('error: NOT_FOUND (code 404): Requested entity was not found.${suffix}')
  console.error('AGY_ERROR: {"short_error":"NOT_FOUND (code 404): Requested entity was not found.","status":"NOT_FOUND","error_code":404,"code_kind":"http","retryable":false,"error_id":"err-78"}')
  console.log(${JSON.stringify(agyResult({ conversation_id: convId, status: 'ERROR', error: 'NOT_FOUND (code 404): Requested entity was not found.', usage: { input_tokens: 1000, output_tokens: 200, total_tokens: 1200 } }))})
  process.exit(${failExitCode})
}
console.log(${JSON.stringify(agyResult({ conversation_id: convId, status: 'SUCCESS', response: 'Recovered cleanly after 404' }))})`,
            'Complete durable task',
          )

          const checkpointStore = createInMemorySessionCheckpointStore()
          const fence = { agentRunUid: 'uid-404', workspaceUid: 'ws-404', attemptGeneration: 1 }
          const waitSpy = vi.fn(async () => {})
          const code = await runAgyCliAdapter(
            f.spec,
            {
              binaryPath: f.fakeAgyPath,
              cwd: f.workspaceDir,
              model: 'gemini-4-neon',
              effort: 'xhigh',
              adcAuth: false,
            },
            {
              waitForTransientRetry: waitSpy,
              transientRetryBackoffMs: 10,
              recovery: { checkpointStore, fence },
              uploadArtifacts: async (artifacts) => artifacts,
              env: { PATH: process.env.PATH, HOME: f.homeDir, INVOCATIONS_PATH: f.invocationsPath },
            },
          )

          expect(code).toBe(0)
          expect(waitSpy).toHaveBeenCalledWith(10, undefined)
          const invocations = await f.readInvocations<{ args: string[]; input: string; preservedEdit: string | null }>()
          expect(invocations).toHaveLength(2)
          expect(invocations[1].args.slice(-2)).toEqual(['--resume', convId])
          expect(invocations[1].preservedEdit).toBe('preserved-edit-v1')
          expect(invocations[1].input).toContain('transient upstream NOT_FOUND (HTTP 404)')
          expect(invocations[1].input).toContain('preserve existing edits')

          const events = await f.readEvents()
          expect(events).toContainEqual(
            expect.objectContaining({
              type: 'transient_error_recovery_queued',
              errorKind: 'not_found_404',
              threadId: convId,
              attempt: 1,
              errorId: 'err-78',
            }),
          )
          expect(events.filter((event) => event?.type === 'transient_error_recovery_started')).toMatchObject([
            {
              errorKind: 'not_found_404',
              threadId: convId,
              attempt: 1,
              previousTurnId: 'turn-1',
              turnId: 'turn-2',
            },
          ])
          const loaded = await checkpointStore.load(fence)
          expect(loaded?.checkpoint.status).toBe('completed')
          expect(loaded?.checkpoint.conversationId).toBe(convId)
          expect(await f.readStatus()).toMatchObject({ status: 'succeeded', exitCode: 0, threadId: convId })
        },
      )

      it('refuses NOT_FOUND 404 retry on startup (unestablished session) and enforces max retry bound', async () => {
        // 1. Unestablished session (e.g. bad model ID on first LLM call: 0 steps, 0 usage) -> fail immediately without retry or needs_reconciliation.
        const unestablished = await createQuotaFixture(
          'agents-agy-notfound-startup-',
          `import { appendFileSync } from 'node:fs'
appendFileSync(process.env.INVOCATIONS_PATH, '1\\n')
console.log(${JSON.stringify(agyInit('conv-bad-model'))})
console.error('AGY_ERROR: {"short_error":"NOT_FOUND (code 404): Requested entity was not found.","status":"NOT_FOUND","error_code":404,"code_kind":"http","retryable":false,"error_id":"err-1"}')
console.log(${JSON.stringify(agyResult({ conversation_id: 'conv-bad-model', status: 'ERROR', error: 'NOT_FOUND (code 404): Requested entity was not found.' }))})
process.exit(3)`,
        )
        const store = createInMemorySessionCheckpointStore()
        const fence = { agentRunUid: 'uid-bad-model', workspaceUid: 'ws-bad-model', attemptGeneration: 1 }
        await expect(
          runAgyCliAdapter(
            unestablished.spec,
            { binaryPath: unestablished.fakeAgyPath, model: 'nonexistent-model', effort: 'xhigh', adcAuth: false },
            {
              transientRetryBackoffMs: 0,
              recovery: { checkpointStore: store, fence },
              uploadArtifacts: async (artifacts) => artifacts,
              env: {
                PATH: process.env.PATH,
                HOME: unestablished.homeDir,
                INVOCATIONS_PATH: unestablished.invocationsPath,
              },
            },
          ),
        ).rejects.toThrow('NOT_FOUND (code 404)')
        expect(await unestablished.readInvocations()).toHaveLength(1)
        expect(await unestablished.readEvents()).toContainEqual(
          expect.objectContaining({ type: 'transient_error_recovery_skipped', reason: 'session_not_established' }),
        )
        expect((await store.load(fence))?.checkpoint.status).toBe('failed')

        // 2. Repeated mid-session 404 stops after MAX_AGY_NOT_FOUND_RECOVERIES (2 retries = 3 total invocations).
        const capped = await createQuotaFixture(
          'agents-agy-notfound-cap-',
          `import { appendFileSync } from 'node:fs'
appendFileSync(process.env.INVOCATIONS_PATH, '1\\n')
console.log(${JSON.stringify(agyInit('conv-cap-404'))})
console.log(${JSON.stringify(agyToolStep({ conversation_id: 'conv-cap-404', step_index: 1, state: 'DONE', tool_name: 'read_file', tool_info: { name: 'read_file', output: 'ok' } }))})
console.error('AGY_ERROR: {"short_error":"NOT_FOUND (code 404): Requested entity was not found.","status":"NOT_FOUND","error_code":404,"code_kind":"http","retryable":false,"error_id":"err-cap"}')
console.log(${JSON.stringify(agyResult({ conversation_id: 'conv-cap-404', status: 'ERROR', error: 'NOT_FOUND (code 404): Requested entity was not found.' }))})
process.exit(3)`,
        )
        await writeNativeState(capped.homeDir, 'conv-cap-404', [
          { step_index: 0, type: 'USER_INPUT', status: 'DONE' },
          { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file' }] },
          { step_index: 2, type: 'GENERIC', status: 'DONE', tool_name: 'read_file' },
        ])
        await expect(
          runAgyCliAdapter(
            capped.spec,
            { binaryPath: capped.fakeAgyPath, model: 'gemini-4-neon', effort: 'xhigh', adcAuth: false },
            {
              transientRetryBackoffMs: 0,
              uploadArtifacts: async (artifacts) => artifacts,
              env: { PATH: process.env.PATH, HOME: capped.homeDir, INVOCATIONS_PATH: capped.invocationsPath },
            },
          ),
        ).rejects.toThrow('NOT_FOUND (code 404)')
        expect(await capped.readInvocations()).toHaveLength(3)
        expect(await capped.readEvents()).toContainEqual(
          expect.objectContaining({
            type: 'transient_error_recovery_skipped',
            reason: 'not_found_retry_limit_reached',
          }),
        )
      })

      it.each([
        {
          name: 'unfinished active tool step in stream',
          streamActiveTool: true,
          transcript: [{ step_index: 0, type: 'USER_INPUT', status: 'DONE' }],
          expectedReason: 'unfinished_tool_steps',
          expectedCode: 'unresolved_tool_calls',
        },
        {
          name: 'still-running background task in native transcript',
          streamActiveTool: false,
          transcript: [
            { step_index: 0, type: 'USER_INPUT', status: 'DONE' },
            { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command' }] },
            {
              step_index: 2,
              type: 'GENERIC',
              status: 'RUNNING',
              content: 'Tool is running as a background task with task id: conv-ambig/task-2',
            },
            {
              step_index: 3,
              type: 'SYSTEM_MESSAGE',
              status: 'DONE',
              content: 'Background command is still running after 60s: git push',
            },
          ],
          expectedReason: 'unresolved_native_tool_calls',
          expectedCode: 'unresolved_tool_calls',
        },
        {
          name: 'pending approval wait in native transcript',
          streamActiveTool: false,
          transcript: [
            { step_index: 0, type: 'USER_INPUT', status: 'DONE' },
            { step_index: 1, type: 'GENERIC', status: 'WAITING_FOR_APPROVAL', tool_name: 'run_command' },
          ],
          expectedReason: 'pending_approval_unresolved',
          expectedCode: 'pending_approval_requires_reconciliation',
        },
        {
          name: 'corrupted native transcript jsonl',
          streamActiveTool: false,
          corruptTranscript: true,
          expectedReason: 'native_state_corrupted',
          expectedCode: 'native_state_corrupted',
        },
        {
          name: 'missing native session files on disk',
          streamActiveTool: false,
          skipNativeFiles: true,
          expectedReason: 'missing_native_session',
          expectedCode: 'missing_native_session',
        },
      ])(
        'surfaces ambiguous NOT_FOUND 404 outcomes as DurableSessionRecoveryError without duplicate retry ($name)',
        async ({ streamActiveTool, transcript, corruptTranscript, skipNativeFiles, expectedReason, expectedCode }) => {
          const convId = 'conv-ambig-404'
          const f = await createQuotaFixture(
            'agents-agy-notfound-ambig-',
            `import { appendFileSync } from 'node:fs'
appendFileSync(process.env.INVOCATIONS_PATH, '1\\n')
console.log(${JSON.stringify(agyInit(convId))})
console.log(${JSON.stringify(agyToolStep({ conversation_id: convId, step_index: 1, state: 'DONE', tool_name: 'read_file', tool_info: { name: 'read_file', output: 'ok' } }))})
${streamActiveTool ? `console.log(${JSON.stringify(agyToolStep({ conversation_id: convId, step_index: 2, state: 'ACTIVE', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'gh pr create' } } }))})` : ''}
console.error('AGY_ERROR: {"short_error":"NOT_FOUND (code 404): Requested entity was not found.","status":"NOT_FOUND","error_code":404,"code_kind":"http","retryable":false,"error_id":"err-ambig"}')
console.log(${JSON.stringify(agyResult({ conversation_id: convId, status: 'ERROR', error: 'NOT_FOUND (code 404): Requested entity was not found.' }))})
process.exit(3)`,
          )
          if (!skipNativeFiles) {
            if (corruptTranscript) {
              const cliHome = join(f.homeDir, '.gemini', 'antigravity-cli')
              await mkdir(join(cliHome, 'conversations'), { recursive: true })
              await mkdir(join(cliHome, 'brain', convId, '.system_generated', 'logs'), { recursive: true })
              await writeFile(join(cliHome, 'conversations', `${convId}.db`), 'SQLite format 3\0ok')
              await writeFile(
                join(cliHome, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl'),
                '{broken-json\n',
              )
            } else if (transcript) {
              await writeNativeState(f.homeDir, convId, transcript)
            }
          }

          const store = createInMemorySessionCheckpointStore()
          const fence = { agentRunUid: 'uid-ambig', workspaceUid: 'ws-ambig', attemptGeneration: 1 }
          const err = await runAgyCliAdapter(
            f.spec,
            { binaryPath: f.fakeAgyPath, model: 'gemini-4-neon', effort: 'xhigh', adcAuth: false },
            {
              transientRetryBackoffMs: 0,
              recovery: { checkpointStore: store, fence },
              uploadArtifacts: async (artifacts) => artifacts,
              env: { PATH: process.env.PATH, HOME: f.homeDir, INVOCATIONS_PATH: f.invocationsPath },
            },
          ).catch((error: unknown) => error)

          expect(err).toBeInstanceOf(DurableSessionRecoveryError)
          expect((err as DurableSessionRecoveryError).code).toBe(expectedCode)
          expect(await f.readInvocations()).toHaveLength(1)
          expect(await f.readEvents()).toContainEqual(
            expect.objectContaining({
              type: 'transient_error_recovery_skipped',
              reason: expectedReason,
              refusalCode: expectedCode,
            }),
          )
          expect((await store.load(fence))?.checkpoint).toMatchObject({
            status: 'needs_reconciliation',
            refusalReason: expectedCode,
          })
        },
      )

      it('distinguishes finished vs running AGY background tasks during native session inspection', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'agents-agy-bg-inspect-'))
        onTestFinished(() => rm(dir, { recursive: true, force: true }))
        await writeNativeState(dir, 'conv-bg-done', [
          { step_index: 0, type: 'USER_INPUT', status: 'DONE' },
          { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command' }] },
          {
            step_index: 2,
            type: 'GENERIC',
            status: 'RUNNING',
            content: 'Tool is running as a background task with task id: conv-bg-done/task-2',
          },
          {
            step_index: 3,
            type: 'SYSTEM_MESSAGE',
            status: 'DONE',
            content: 'Task id "conv-bg-done/task-2" finished with result:\nCommand exited with code 0.',
          },
        ])
        const clean = await inspectAgyNativeSession({ homeDir: dir, conversationId: 'conv-bg-done' })
        expect(clean.unresolvedToolCallIds).toEqual([])
        expect(clean.threadStatus).toBe('idle')

        await writeNativeState(dir, 'conv-bg-running', [
          { step_index: 0, type: 'USER_INPUT', status: 'DONE' },
          { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command' }] },
          {
            step_index: 2,
            type: 'GENERIC',
            status: 'RUNNING',
            content: 'Tool is running as a background task with task id: conv-bg-running/task-2',
          },
          {
            step_index: 3,
            type: 'SYSTEM_MESSAGE',
            status: 'DONE',
            content: 'Background command is still running after 60s: sleep 600',
          },
        ])
        const running = await inspectAgyNativeSession({ homeDir: dir, conversationId: 'conv-bg-running' })
        expect(running.unresolvedToolCallIds).toContain('step-2')
        expect(running.threadStatus).toBe('active')
      })

      it('records non-empty redacted error details when VCS checkout fails in runAgyCliAdapter (pwqlp empty-error regression)', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'agents-agy-checkout-err-'))
        onTestFinished(() => rm(dir, { recursive: true, force: true }))
        const runPath = join(dir, 'run.json')
        const statusPath = join(dir, 'status.json')
        const logPath = join(dir, 'runner.log')
        const cwd = join(dir, 'lab')
        await writeFile(
          runPath,
          JSON.stringify({
            prompt: 'test',
            vcs: { repository: 'proompteng/lab', baseBranch: 'main', headBranch: 'codex/test', writeEnabled: false },
          }),
        )

        const err = await runAgyCliAdapter(
          { provider: 'agy-ultra', payloads: { eventFilePath: runPath }, artifacts: { statusPath, logPath } },
          { binaryPath: '/usr/local/bin/agy', cwd, model: 'gemini-4-neon', effort: 'xhigh', adcAuth: false },
          {
            runCommand: async () => ({
              exitCode: 128,
              stdout: '',
              stderr: 'fatal: unable to access https://user:ghp_secret123@github.com/proompteng/lab.git/: HTTP 503',
            }),
            uploadArtifacts: async (artifacts) => artifacts,
            env: { PATH: process.env.PATH, HOME: dir },
          },
        ).catch((error: unknown) => error)

        expect(err).toBeInstanceOf(Error)
        expect((err as Error).message).toContain('CodexRunnerWorkspaceError')
        expect((err as Error).message).toContain('HTTP 503')
        expect((err as Error).message).not.toContain('ghp_secret123')
        const status = JSON.parse(await readFile(statusPath, 'utf8'))
        expect(status.status).toBe('failed')
        expect(status.error).toContain('CodexRunnerWorkspaceError')
        expect(status.error).toContain('HTTP 503')
        expect(status.error).not.toContain('ghp_secret123')
        const log = await readFile(logPath, 'utf8')
        expect(log).toContain('CodexRunnerWorkspaceError')
        expect(log).toContain('HTTP 503')
        expect(log).not.toContain('ghp_secret123')
      })
    })
  })

  describe('Orchestrator Neon settings and exit-2 failure diagnostics', () => {
    it('omits --effort and passes display-name orchestrator.planner via --settings for Orchestrator Neon XHigh', () => {
      const args = buildAgyArgs({
        model: 'gemini-pro-orchestrator-neon',
        effort: 'xhigh',
        adcAuth: false,
      })
      expect(args).toContain('--model')
      expect(args[args.indexOf('--model') + 1]).toBe('gemini-pro-orchestrator-neon')
      expect(args).not.toContain('--effort')
      const settingsIdx = args.indexOf('--settings')
      expect(settingsIdx).toBeGreaterThan(-1)
      expect(JSON.parse(args[settingsIdx + 1]!)).toEqual({
        orchestrator: {
          planner: 'Gemini 4 Neon (XHigh)',
        },
      })

      const withExecutor = buildAgyArgs({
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
      expect(withExecutor).not.toContain('--effort')
      expect(JSON.parse(withExecutor[withExecutor.indexOf('--settings') + 1]!)).toEqual({
        theme: 'dark',
        orchestrator: {
          planner: 'Gemini 4 Neon (XHigh)',
          executor: 'Gemini 4 Hydrogen (Medium)',
        },
      })
    })

    it('records observed planner, executor, and handoff from transcript.jsonl in runner status', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'agents-agy-orch-status-'))
      onTestFinished(() => rm(dir, { recursive: true, force: true }))
      const homeDir = join(dir, 'home')
      const runPath = join(dir, 'run.json')
      const resultPath = join(dir, 'result.json')
      const statusPath = join(dir, 'status.json')
      const logPath = join(dir, 'runner.log')
      const argvDumpPath = join(dir, 'argv.json')
      const fakeAgyPath = join(dir, 'fake-agy-orch')

      await writeFile(runPath, JSON.stringify({ implementation: { text: 'Implement feature' } }))
      await writeFile(
        fakeAgyPath,
        `#!/usr/bin/env bun
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
writeFileSync(${JSON.stringify(argvDumpPath)}, JSON.stringify(process.argv.slice(2)))
const convId = 'conv-orch-neon-1'
const logsDir = join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs')
mkdirSync(logsDir, { recursive: true })
writeFileSync(
  join(logsDir, 'transcript.jsonl'),
  [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Implement feature' }),
    JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-xhigh', tool_calls: [{ name: 'exit_plan_mode', args: { plan: '1. Edit' } }] }),
    JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'Plan mode is off.' }),
    JSON.stringify({ step_index: 3, type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'Plan mode is off: this turn runs on the execution model.' }),
    JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-hydrogen-high', tool_calls: [{ name: 'write_file', args: {} }] }),
    JSON.stringify({ step_index: 5, type: 'GENERIC', status: 'DONE', content: 'Created file.' }),
    JSON.stringify({ step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-hydrogen-high', content: 'DONE' }),
  ].join('\\n') + '\\n',
)
console.log(JSON.stringify({ event: 'init', conversation_id: convId, init: { model: 'gemini-pro-orchestrator-neon', cwd: process.cwd() } }))
console.log(JSON.stringify({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'DONE' } }))
`,
        'utf8',
      )
      await chmod(fakeAgyPath, 0o755)

      const exitCode = await runAgyCliAdapter(
        {
          provider: 'agy-ultra',
          payloads: { eventFilePath: runPath },
          artifacts: { resultPath, statusPath, logPath },
        },
        {
          binaryPath: fakeAgyPath,
          model: 'gemini-pro-orchestrator-neon',
          effort: 'xhigh',
          adcAuth: false,
        },
        {
          uploadArtifacts: async (artifacts) => artifacts,
          env: { PATH: process.env.PATH, HOME: homeDir },
        },
      )

      expect(exitCode).toBe(0)
      const argv = JSON.parse(await readFile(argvDumpPath, 'utf8')) as string[]
      expect(argv).not.toContain('--effort')
      expect(JSON.parse(argv[argv.indexOf('--settings') + 1]!)).toEqual({
        orchestrator: { planner: 'Gemini 4 Neon (XHigh)' },
      })

      const status = JSON.parse(await readFile(statusPath, 'utf8'))
      expect(status).toMatchObject({
        status: 'succeeded',
        exitCode: 0,
        model: 'gemini-pro-orchestrator-neon',
        effort: 'xhigh',
        orchestrator: {
          planner: 'Gemini 4 Neon (XHigh)',
          observedPlanner: 'gemini-4-neon-xhigh',
          observedExecutor: 'gemini-4-hydrogen-high',
          handoffObserved: true,
        },
      })
    })

    it('reports non-zero exit code after SUCCESS without misleading "agy-cli finished with status SUCCESS"', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'agents-agy-exit2-success-'))
      onTestFinished(() => rm(dir, { recursive: true, force: true }))
      const runPath = join(dir, 'run.json')
      const statusPath = join(dir, 'status.json')
      const logPath = join(dir, 'runner.log')
      const fakeAgyPath = join(dir, 'fake-agy-exit2')

      await writeFile(runPath, JSON.stringify({ implementation: { text: 'Exit 2 after SUCCESS' } }))
      await writeFile(
        fakeAgyPath,
        `#!/usr/bin/env bun
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-exit2' }))
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-exit2', status: 'SUCCESS', response: 'partial work' } }))
console.error('fatal: write /root/.gemini/state: no space left on device (token=ghp_123456789012345678901234567890123456)')
process.exit(2)
`,
        'utf8',
      )
      await chmod(fakeAgyPath, 0o755)

      await expect(
        runAgyCliAdapter(
          {
            provider: 'agy-ultra',
            payloads: { eventFilePath: runPath },
            artifacts: { statusPath, logPath },
          },
          { binaryPath: fakeAgyPath, model: 'gemini-4-neon', effort: 'xhigh', adcAuth: false },
          {
            uploadArtifacts: async (artifacts) => artifacts,
            env: { PATH: process.env.PATH, HOME: join(dir, 'home'), AGENT_RUN_NAME: 'agy-ultra-test-exit2' },
          },
        ),
      ).rejects.toThrow(
        /agy-cli exited with code 2 after reporting status SUCCESS: fatal: write .* no space left on device/,
      )

      const status = JSON.parse(await readFile(statusPath, 'utf8'))
      expect(status).toMatchObject({
        status: 'failed',
        exitCode: 2,
      })
      expect(status.error).toContain('agy-cli exited with code 2 after reporting status SUCCESS')
      expect(status.error).not.toBe('agy-cli finished with status SUCCESS')
      expect(status.error).not.toContain('ghp_123456789012345678901234567890123456')

      const logContent = await readFile(logPath, 'utf8')
      const stderrLine = logContent
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find((entry) => (entry.event as Record<string, unknown> | undefined)?.type === 'stderr')
      expect(stderrLine).toMatchObject({
        agent_run: 'agy-ultra-test-exit2',
        provider: 'agy-ultra',
        component: 'agy-cli',
      })

      expect(
        formatAgyTurnFailureMessage({
          exitCode: 2,
          exitSignal: null,
          terminalResult: { status: 'SUCCESS', finishedReason: 'completed' },
          stderrTail: '',
          geminiHomeTmpfs: {
            usedBytes: 4096 * 1024 * 1024,
            limitBytes: 4096 * 1024 * 1024,
            availableBytes: 0,
          },
        }),
      ).toBe(
        'agy-cli exited with code 2 after reporting status SUCCESS (finished_reason: completed) (gemini-home tmpfs 4096MiB/4096MiB)',
      )

      expect(
        formatAgyTurnFailureMessage({
          exitCode: 2,
          exitSignal: null,
          terminalResult: { status: 'SUCCESS' },
          stderrTail: '',
          geminiHomeTmpfs: {
            usedBytes: 64 * 1024 * 1024,
            limitBytes: 4096 * 1024 * 1024,
            availableBytes: 4032 * 1024 * 1024,
          },
        }),
      ).toBe('agy-cli exited with code 2 after reporting status SUCCESS')
    })

    it('recovers mid-session NOT_FOUND 404 right after Orchestrator Neon exit_plan_mode handoff via --resume', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'agents-agy-orch-404-'))
      onTestFinished(() => rm(dir, { recursive: true, force: true }))
      const homeDir = join(dir, 'home')
      const workspaceDir = join(dir, 'workspace')
      await mkdir(workspaceDir, { recursive: true })
      const runPath = join(dir, 'run.json')
      const resultPath = join(dir, 'result.json')
      const statusPath = join(dir, 'status.json')
      const logPath = join(dir, 'runner.log')
      const invocationsPath = join(dir, 'invocations.jsonl')
      const fakeAgyPath = join(dir, 'fake-agy-orch-404')
      const convId = 'conv-orch-handoff-404'

      await writeFile(runPath, JSON.stringify({ implementation: { text: 'Plan and edit workspace' } }))
      await writeFile(
        fakeAgyPath,
        `#!/usr/bin/env bun
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const args = process.argv.slice(2)
const isResume = args.includes('--resume')
const input = JSON.parse(readFileSync(0, 'utf8').trim()).message.content
appendFileSync(${JSON.stringify(invocationsPath)}, JSON.stringify({
  args,
  input,
  preservedEdit: existsSync(join(process.cwd(), 'handoff-wip.txt'))
    ? readFileSync(join(process.cwd(), 'handoff-wip.txt'), 'utf8')
    : null,
}) + '\\n')
const cliHome = join(process.env.HOME ?? '', '.gemini', 'antigravity-cli')
const logsDir = join(cliHome, 'brain', ${JSON.stringify(convId)}, '.system_generated', 'logs')
mkdirSync(join(cliHome, 'conversations'), { recursive: true })
mkdirSync(logsDir, { recursive: true })
writeFileSync(join(cliHome, 'conversations', ${JSON.stringify(`${convId}.db`)}), 'SQLite format 3\\0ok')
console.log(JSON.stringify({ event: 'init', conversation_id: ${JSON.stringify(convId)} }))
if (!isResume) {
  writeFileSync(join(process.cwd(), 'handoff-wip.txt'), 'kept-across-404')
  writeFileSync(
    join(logsDir, 'transcript.jsonl'),
    [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-xhigh', tool_calls: [{ name: 'exit_plan_mode' }] },
      { step_index: 2, type: 'GENERIC', status: 'DONE', tool_name: 'exit_plan_mode', content: 'Plan mode is off.' },
      { step_index: 3, type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'Plan mode is off: this turn runs on the execution model.' },
    ].map((e) => JSON.stringify(e)).join('\\n') + '\\n',
  )
  console.log(JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: ${JSON.stringify(convId)},
      step_index: 2,
      step_type: 'tool',
      state: 'DONE',
      tool_name: 'exit_plan_mode',
      tool_info: { name: 'exit_plan_mode', output: 'Plan mode is off.' },
    },
  }))
  console.error('AGY_ERROR: {"short_error":"NOT_FOUND (code 404): Requested entity was not found.","status":"NOT_FOUND","error_code":404,"code_kind":"http","retryable":false,"error_id":"err-handoff-404"}')
  console.log(JSON.stringify({
    event: 'result',
    result: {
      conversation_id: ${JSON.stringify(convId)},
      status: 'ERROR',
      error: 'NOT_FOUND (code 404): Requested entity was not found.',
      usage: { input_tokens: 1200, output_tokens: 250, total_tokens: 1450 },
    },
  }))
  process.exit(3)
}
appendFileSync(
  join(logsDir, 'transcript.jsonl'),
  [
    { step_index: 4, type: 'USER_INPUT', status: 'DONE' },
    { step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-hydrogen-high', content: 'Executor finished cleanly' },
  ].map((e) => JSON.stringify(e)).join('\\n') + '\\n',
)
console.log(JSON.stringify({
  event: 'result',
  result: {
    conversation_id: ${JSON.stringify(convId)},
    status: 'SUCCESS',
    response: 'Executor finished cleanly',
  },
}))
`,
        'utf8',
      )
      await chmod(fakeAgyPath, 0o755)

      const checkpointStore = createInMemorySessionCheckpointStore()
      const fence = { agentRunUid: 'uid-orch-404', workspaceUid: 'ws-orch-404', attemptGeneration: 1 }
      const waitSpy = vi.fn(async () => {})
      const exitCode = await runAgyCliAdapter(
        {
          provider: 'agy-ultra',
          payloads: { eventFilePath: runPath },
          artifacts: { statusPath, logPath, resultPath },
        },
        {
          binaryPath: fakeAgyPath,
          cwd: workspaceDir,
          model: 'gemini-pro-orchestrator-neon',
          effort: 'xhigh',
          adcAuth: false,
        },
        {
          waitForTransientRetry: waitSpy,
          transientRetryBackoffMs: 10,
          recovery: { checkpointStore, fence },
          uploadArtifacts: async (artifacts) => artifacts,
          env: { PATH: process.env.PATH, HOME: homeDir },
        },
      )

      expect(exitCode).toBe(0)
      expect(waitSpy).toHaveBeenCalledWith(10, undefined)
      const invocations = (await readFile(invocationsPath, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { args: string[]; input: string; preservedEdit: string | null })
      expect(invocations).toHaveLength(2)
      expect(invocations[1]!.args).not.toContain('--effort')
      expect(invocations[1]!.args[invocations[1]!.args.indexOf('--model') + 1]).toBe('gemini-pro-orchestrator-neon')
      expect(JSON.parse(invocations[1]!.args[invocations[1]!.args.indexOf('--settings') + 1]!)).toEqual({
        orchestrator: { planner: 'Gemini 4 Neon (XHigh)' },
      })
      expect(invocations[1]!.args.slice(-2)).toEqual(['--resume', convId])
      expect(invocations[1]!.preservedEdit).toBe('kept-across-404')
      expect(invocations[1]!.input).toContain('transient upstream NOT_FOUND (HTTP 404)')

      const status = JSON.parse(await readFile(statusPath, 'utf8'))
      expect(status).toMatchObject({
        status: 'succeeded',
        exitCode: 0,
        threadId: convId,
        model: 'gemini-pro-orchestrator-neon',
        effort: 'xhigh',
        orchestrator: {
          planner: 'Gemini 4 Neon (XHigh)',
          observedPlanner: 'gemini-4-neon-xhigh',
          observedExecutor: 'gemini-4-hydrogen-high',
          handoffObserved: true,
        },
      })
      const loaded = await checkpointStore.load(fence)
      expect(loaded?.checkpoint.status).toBe('completed')
      expect(loaded?.checkpoint.conversationId).toBe(convId)
    })

    it('refuses NOT_FOUND 404 retry when an Orchestrator executor tool step is still RUNNING', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'agents-agy-orch-404-running-'))
      onTestFinished(() => rm(dir, { recursive: true, force: true }))
      const homeDir = join(dir, 'home')
      const runPath = join(dir, 'run.json')
      const statusPath = join(dir, 'status.json')
      const logPath = join(dir, 'runner.log')
      const invocationsPath = join(dir, 'invocations.jsonl')
      const fakeAgyPath = join(dir, 'fake-agy-orch-404-running')
      const convId = 'conv-orch-running-404'

      await writeFile(runPath, JSON.stringify({ implementation: { text: 'Edit file after handoff' } }))
      await writeFile(
        fakeAgyPath,
        `#!/usr/bin/env bun
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
appendFileSync(${JSON.stringify(invocationsPath)}, '1\\n')
const cliHome = join(process.env.HOME ?? '', '.gemini', 'antigravity-cli')
const logsDir = join(cliHome, 'brain', ${JSON.stringify(convId)}, '.system_generated', 'logs')
mkdirSync(join(cliHome, 'conversations'), { recursive: true })
mkdirSync(logsDir, { recursive: true })
writeFileSync(join(cliHome, 'conversations', ${JSON.stringify(`${convId}.db`)}), 'SQLite format 3\\0ok')
writeFileSync(
  join(logsDir, 'transcript.jsonl'),
  [
    { step_index: 0, type: 'USER_INPUT', status: 'DONE' },
    { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-xhigh', tool_calls: [{ name: 'exit_plan_mode' }] },
    { step_index: 2, type: 'GENERIC', status: 'DONE', tool_name: 'exit_plan_mode', content: 'Plan mode is off.' },
    { step_index: 3, type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'Plan mode is off: this turn runs on the execution model.' },
    { step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-hydrogen-high', tool_calls: [{ name: 'write_file' }] },
    { step_index: 5, type: 'GENERIC', status: 'RUNNING', tool_name: 'write_file' },
  ].map((e) => JSON.stringify(e)).join('\\n') + '\\n',
)
console.log(JSON.stringify({ event: 'init', conversation_id: ${JSON.stringify(convId)} }))
console.log(JSON.stringify({
  event: 'step_update',
  step_update: {
    conversation_id: ${JSON.stringify(convId)},
    step_index: 2,
    step_type: 'tool',
    state: 'DONE',
    tool_name: 'exit_plan_mode',
    tool_info: { name: 'exit_plan_mode', output: 'Plan mode is off.' },
  },
}))
console.error('AGY_ERROR: {"short_error":"NOT_FOUND (code 404): Requested entity was not found.","status":"NOT_FOUND","error_code":404,"code_kind":"http","retryable":false,"error_id":"err-running-404"}')
console.log(JSON.stringify({
  event: 'result',
  result: {
    conversation_id: ${JSON.stringify(convId)},
    status: 'ERROR',
    error: 'NOT_FOUND (code 404): Requested entity was not found.',
  },
}))
process.exit(3)
`,
        'utf8',
      )
      await chmod(fakeAgyPath, 0o755)

      const checkpointStore = createInMemorySessionCheckpointStore()
      const fence = { agentRunUid: 'uid-orch-running', workspaceUid: 'ws-orch-running', attemptGeneration: 1 }
      const err = await runAgyCliAdapter(
        {
          provider: 'agy-ultra',
          payloads: { eventFilePath: runPath },
          artifacts: { statusPath, logPath },
        },
        {
          binaryPath: fakeAgyPath,
          model: 'gemini-pro-orchestrator-neon',
          effort: 'xhigh',
          adcAuth: false,
        },
        {
          transientRetryBackoffMs: 0,
          recovery: { checkpointStore, fence },
          uploadArtifacts: async (artifacts) => artifacts,
          env: { PATH: process.env.PATH, HOME: homeDir },
        },
      ).catch((error: unknown) => error)

      expect(err).toBeInstanceOf(DurableSessionRecoveryError)
      expect((err as DurableSessionRecoveryError).code).toBe('unresolved_tool_calls')
      expect((await readFile(invocationsPath, 'utf8')).trim().split('\n')).toHaveLength(1)
      expect((await checkpointStore.load(fence))?.checkpoint).toMatchObject({
        status: 'needs_reconciliation',
        refusalReason: 'unresolved_tool_calls',
      })
    })

    it('fails closed to needs_reconciliation on mid-tool steering interrupt (576mx regression) and saves idle on clean model-boundary interrupt', async () => {
      // 1. Mid-tool steering interrupt (ACTIVE tool never finishes) -> needs_reconciliation without turn 2 crash.
      const dir1 = await mkdtemp(join(tmpdir(), 'agents-agy-576mx-'))
      onTestFinished(() => rm(dir1, { recursive: true, force: true }))
      const home1 = join(dir1, 'home')
      const runPath1 = join(dir1, 'run.json')
      const statusPath1 = join(dir1, 'status.json')
      const logPath1 = join(dir1, 'runner.log')
      const invocationsPath1 = join(dir1, 'invocations.jsonl')
      const fakeAgyPath1 = join(dir1, 'fake-agy-576mx')
      await writeFile(runPath1, JSON.stringify({ implementation: { text: 'Schedule cron' } }))
      await writeFile(
        fakeAgyPath1,
        `#!/usr/bin/env bun
import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(invocationsPath1)}, '1\\n')
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-576mx' }))
console.log(JSON.stringify({
  event: 'step_update',
  step_update: {
    conversation_id: 'conv-576mx',
    step_index: 1,
    step_type: 'tool',
    state: 'ACTIVE',
    tool_name: 'schedule',
    tool_info: { name: 'schedule', parameters: { CronExpression: '*/5 * * * *' } },
  },
}))
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-576mx', status: 'INTERRUPTED' } }))
process.exit(130)
`,
        'utf8',
      )
      await chmod(fakeAgyPath1, 0o755)
      const store1 = createInMemorySessionCheckpointStore()
      const fence1 = { agentRunUid: 'uid-576mx', workspaceUid: 'ws-576mx', attemptGeneration: 1 }
      const err = await runAgyCliAdapter(
        {
          provider: 'agy-ultra',
          payloads: { eventFilePath: runPath1 },
          artifacts: { statusPath: statusPath1, logPath: logPath1 },
        },
        { binaryPath: fakeAgyPath1, model: 'gemini-4-neon', adcAuth: false },
        {
          recovery: { checkpointStore: store1, fence: fence1 },
          steeringPollIntervalMs: 5000,
          steeringTransport: {
            list: async () => [
              {
                id: '00000000-0000-4000-8000-000000000576',
                seq: 1,
                mode: 'interrupt',
                message: 'Stop and pivot',
                sender: 'ops',
                createdAt: new Date().toISOString(),
                status: 'queued',
              },
            ],
            ack: vi.fn(),
          },
          uploadArtifacts: async (artifacts) => artifacts,
          env: { PATH: process.env.PATH, HOME: home1 },
        },
      ).catch((error: unknown) => error)

      expect(err).toBeInstanceOf(DurableSessionRecoveryError)
      expect((err as DurableSessionRecoveryError).code).toBe('unresolved_tool_calls')
      expect((await readFile(invocationsPath1, 'utf8')).trim().split('\n')).toHaveLength(1)
      expect((await store1.load(fence1))?.checkpoint).toMatchObject({
        status: 'needs_reconciliation',
        refusalReason: 'unresolved_tool_calls',
      })
      expect(JSON.parse(await readFile(statusPath1, 'utf8'))).toMatchObject({
        reconciliationReason: 'unresolved_tool_calls',
      })

      // 2. Clean model-boundary interrupt (zero unfinished tools) -> saves 'idle' before boundary and completes Turn 2.
      const dir2 = await mkdtemp(join(tmpdir(), 'agents-agy-clean-int-'))
      onTestFinished(() => rm(dir2, { recursive: true, force: true }))
      const home2 = join(dir2, 'home')
      const runPath2 = join(dir2, 'run.json')
      const statusPath2 = join(dir2, 'status.json')
      const logPath2 = join(dir2, 'runner.log')
      const invocationsPath2 = join(dir2, 'invocations.jsonl')
      const fakeAgyPath2 = join(dir2, 'fake-agy-clean-int')
      await writeFile(runPath2, JSON.stringify({ implementation: { text: 'Start model work' } }))
      await writeFile(
        fakeAgyPath2,
        `#!/usr/bin/env bun
import { appendFileSync, readFileSync } from 'node:fs'
const countPath = ${JSON.stringify(invocationsPath2)}
appendFileSync(countPath, '1\\n')
const n = readFileSync(countPath, 'utf8').trim().split('\\n').length
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-clean-int' }))
if (n === 1) {
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-clean-int', status: 'INTERRUPTED' } }))
  process.exit(130)
}
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-clean-int', status: 'SUCCESS', response: 'Pivoted cleanly' } }))
`,
        'utf8',
      )
      await chmod(fakeAgyPath2, 0o755)
      const store2 = createInMemorySessionCheckpointStore()
      const fence2 = { agentRunUid: 'uid-clean-int', workspaceUid: 'ws-clean-int', attemptGeneration: 1 }
      const savedStatuses: string[] = []
      const trackedStore2 = {
        ...store2,
        save: async (cp: Parameters<typeof store2.save>[0], opts?: Parameters<typeof store2.save>[1]) => {
          savedStatuses.push(cp.status)
          return store2.save(cp, opts)
        },
      }
      const directiveId2 = '00000000-0000-4000-8000-000000000577'
      const queue2 = [
        {
          id: directiveId2,
          seq: 1,
          mode: 'interrupt' as const,
          message: 'Pivot now',
          sender: 'ops',
          createdAt: new Date().toISOString(),
          status: 'queued' as const,
        },
      ]
      let prePollDone = false
      const exitCode2 = await runAgyCliAdapter(
        {
          provider: 'agy-ultra',
          payloads: { eventFilePath: runPath2 },
          artifacts: { statusPath: statusPath2, logPath: logPath2 },
        },
        { binaryPath: fakeAgyPath2, model: 'gemini-4-neon', adcAuth: false },
        {
          recovery: { checkpointStore: trackedStore2, fence: fence2 },
          inspectNativeSession: async ({ conversationId }) => ({
            provider: 'agy-cli',
            available: true,
            conversationId,
            sessionExists: true,
            threadStatus: 'idle',
            waitingOnApproval: false,
            waitingOnUserInput: false,
            unresolvedToolCallIds: [],
            observedOperationCorrelationIds: [],
          }),
          steeringPollIntervalMs: 5000,
          steeringTransport: {
            list: async (after) => {
              if (!prePollDone) {
                prePollDone = true
                return []
              }
              return queue2.filter((d) => d.seq > after)
            },
            ack: async (id, ack) => Object.assign(queue2.find((d) => d.id === id)!, ack),
          },
          uploadArtifacts: async (artifacts) => artifacts,
          env: { PATH: process.env.PATH, HOME: home2 },
        },
      )
      expect(exitCode2).toBe(0)
      expect(savedStatuses).not.toContain('cancelled')
      expect(savedStatuses).toContain('idle')
      expect((await readFile(invocationsPath2, 'utf8')).trim().split('\n')).toHaveLength(2)
      expect((await store2.load(fence2))?.checkpoint.status).toBe('completed')
    })

    it('continues steering turn 2 cleanly after turn 1 exits 0/SUCCESS even if transcript retains a stale RUNNING background tool', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'agents-agy-continuity-steer-'))
      onTestFinished(() => rm(dir, { recursive: true, force: true }))
      const home = join(dir, 'home')
      const runPath = join(dir, 'run.json')
      const statusPath = join(dir, 'status.json')
      const logPath = join(dir, 'runner.log')
      const invocationsPath = join(dir, 'invocations.jsonl')
      const fakeAgyPath = join(dir, 'fake-agy-continuity-steer')
      await writeFile(runPath, JSON.stringify({ implementation: { text: 'Open PR and wait' } }))
      await writeFile(
        fakeAgyPath,
        `#!/usr/bin/env bun
import { appendFileSync, readFileSync } from 'node:fs'
const countPath = ${JSON.stringify(invocationsPath)}
appendFileSync(countPath, '1\\n')
const n = readFileSync(countPath, 'utf8').trim().split('\\n').length
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-continuity' }))
if (n === 1) {
  console.log(JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: 'conv-continuity',
      step_index: 458,
      step_type: 'tool',
      state: 'ACTIVE',
      tool_name: 'run_command',
      tool_info: { name: 'run_command', parameters: { CommandLine: 'gh pr checks' } },
    },
  }))
  console.log(JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: 'conv-continuity',
      step_index: 458,
      step_type: 'tool',
      state: 'DONE',
      tool_name: 'run_command',
      tool_info: { name: 'run_command', exit_code: 0, output: 'ok' },
    },
  }))
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-continuity', status: 'SUCCESS', response: 'Opened PR' } }))
  process.exit(0)
}
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-continuity', status: 'SUCCESS', response: 'Applied steer' } }))
`,
        'utf8',
      )
      await chmod(fakeAgyPath, 0o755)
      const store = createInMemorySessionCheckpointStore()
      const fence = { agentRunUid: 'uid-continuity', workspaceUid: 'ws-continuity', attemptGeneration: 1 }
      const directiveId = '00000000-0000-4000-8000-000000000578'
      const queue = [
        {
          id: directiveId,
          seq: 1,
          mode: 'steer' as const,
          message: 'Follow up on bootstrap retries',
          sender: 'oidc:greg',
          createdAt: new Date().toISOString(),
          status: 'queued' as const,
        },
      ]
      let prePollDone = false
      const exitCode = await runAgyCliAdapter(
        {
          provider: 'agy-ultra',
          payloads: { eventFilePath: runPath },
          artifacts: { statusPath, logPath },
        },
        { binaryPath: fakeAgyPath, model: 'gemini-4-neon', adcAuth: false },
        {
          recovery: { checkpointStore: store, fence },
          inspectNativeSession: async ({ conversationId }) => ({
            provider: 'agy-cli',
            available: true,
            conversationId,
            sessionExists: true,
            threadStatus: 'active',
            waitingOnApproval: false,
            waitingOnUserInput: false,
            lastTurn: {
              status: 'in_progress',
              hasAssistantResponse: false,
              toolCalls: [
                { toolCallId: 'step-458', toolName: 'run_command', kind: 'commandExecution', status: 'in_progress' },
              ],
            },
            unresolvedToolCallIds: ['step-458'],
            observedOperationCorrelationIds: [],
          }),
          steeringPollIntervalMs: 5000,
          steeringTransport: {
            list: async (after) => {
              if (!prePollDone) {
                prePollDone = true
                return []
              }
              return queue.filter((d) => d.seq > after)
            },
            ack: async (id, ack) => Object.assign(queue.find((d) => d.id === id)!, ack),
          },
          uploadArtifacts: async (artifacts) => artifacts,
          env: { PATH: process.env.PATH, HOME: home },
        },
      )
      expect(exitCode).toBe(0)
      expect((await readFile(invocationsPath, 'utf8')).trim().split('\n')).toHaveLength(2)
      expect(queue[0]).toMatchObject({ status: 'applied' })
      expect((await store.load(fence))?.checkpoint.status).toBe('completed')
    })
  })
})
