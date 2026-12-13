import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import {
  buildAgyArgs,
  composeAgyPrompt,
  DEFAULT_AGY_BINARY_PATH,
  resolveAgyBinaryPath,
  runAgyCliAdapter,
  stageAgyCredentials,
} from './agy-cli'

const envKeys = [
  'AGENT_RUN_UID',
  'AGENT_RUN_NAMESPACE',
  'AGENT_RUN_POD_NAME',
  'AGENTS_AGY_BINARY',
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
})
