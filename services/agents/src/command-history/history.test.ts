import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { capture, digest, normalizeCommand } from '@proompteng/agent-contracts/src/command-history'
import { afterEach, expect, it, vi } from 'vitest'

import { memoryIdentityFixture } from '../memory-mcp/__tests__/identity'
import { MEMORY_ACCESS_ANNOTATION } from '../memory-mcp/config'
import { createMemoryMcpHandler } from '../memory-mcp/server'
import { createRunnerTelemetry } from '../runner/telemetry'
import { type Example, sample, recent } from './model'
import { commandStore, decode, noSearchMatches } from './store'
import { selectCommands } from './tools'

it('distinguishes an empty Atuin search from a failed search', () => {
  const empty = Object.assign(new Error(), { code: 1, stdout: '', stderr: '' })
  expect(noSearchMatches(empty)).toBe(true)
  expect(noSearchMatches(Object.assign(new Error(), empty, { stderr: 'database busy' }))).toBe(false)
  expect(noSearchMatches(Object.assign(new Error(), empty, { stdout: 'partial' }))).toBe(false)
  expect(noSearchMatches(Object.assign(new Error(), empty, { code: 2 }))).toBe(false)
  expect(noSearchMatches(new Error('timeout'))).toBe(false)
})

it('uses the private volume for SQLite and repairs incomplete syncs before serving a search', async () => {
  const home = await mkdtemp(join(tmpdir(), 'history-index-'))
  const url = 'https://history.invalid'
  const binary = join(home, 'client')
  try {
    await writeFile(join(home, 'authenticated'), url)
    await writeFile(
      binary,
      `#!/bin/sh
set -eu
test "$TMPDIR" = "$HOME"
case "$1" in
  sync)
    if [ ! -e "$HOME/downloaded" ]; then
      touch "$HOME/downloaded"
      echo "warning: failed to build history: disk I/O error" >&2
    fi ;;
  store)
    test "$*" = "store rebuild history"
    if [ ! -e "$HOME/retry" ]; then touch "$HOME/retry"; exit 2; fi
    touch "$HOME/ready" ;;
  search) test -e "$HOME/ready" || exit 2 ;;
  *) exit 2 ;;
esac
`,
      { mode: 0o700 },
    )
    const store = commandStore(home, url, home, binary)
    await expect(store.read()).rejects.toThrow('Atuin client failed during store')
    await expect(store.read()).resolves.toEqual([])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

const root = '/workspace/lab'
const now = Date.now()
const make = (command: string, exit = 0, secondsAgo = 0, session = 'a'): Example => ({
  id: digest(command, String(secondsAgo), session),
  command,
  exit,
  cwd: 'services/agents',
  durationMs: 170,
  at: new Date(now - secondsAgo * 1000).toISOString(),
  session: digest(session),
  source: 'codex',
})
const request = (path: string, body: unknown, token = 'test-projected-token') =>
  new Request('http://127.0.0.1' + path, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(body),
  })

function setup() {
  const identity = memoryIdentityFixture()
  const rows: Example[] = []
  const handle = createMemoryMcpHandler({
    verify: identity.verify,
    store: { get: vi.fn(), list: vi.fn(), persist: vi.fn(), retrieve: vi.fn(), retire: vi.fn() },
    history: {
      add: async (batch) => {
        rows.push(...batch)
        return batch.length
      },
      read: async () => recent(rows),
    },
  })
  let currentToken = 'test-projected-token'
  const call = async (name: string, args: unknown = {}) =>
    (
      await handle(
        request(
          '/mcp',
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: args },
          },
          currentToken,
        ),
      )
    ).json()
  return {
    ...identity,
    rows,
    handle,
    call,
    rotate: (token: string) => {
      currentToken = token
      identity.rotate(token)
    },
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

it('publishes completed commands once under the projected identity, without private input, paths or output', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-history-'))
  const tokenPath = join(directory, 'token')
  const { handle, call, rows, rotate } = setup()
  try {
    vi.stubEnv('AGENTS_COMMAND_HISTORY', 'enabled')
    vi.stubEnv('AGENTS_MEMORY_MCP_URL', 'http://127.0.0.1/mcp')
    vi.stubEnv('AGENTS_MEMORY_MCP_TOKEN_PATH', tokenPath)
    const bodies: string[] = []
    vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
      expect(init.redirect).toBe('error')
      bodies.push(String(init.body))
      return handle(new Request(url, init))
    })
    const telemetry = createRunnerTelemetry({ cwd: root, write: () => {} })
    const observe = (id: string, command: string, cwd: string) =>
      telemetry.observe({
        method: 'item/completed',
        params: {
          item: {
            type: 'commandExecution',
            id,
            command,
            exitCode: 0,
            durationMs: 34,
            cwd,
            aggregatedOutput: 'private output',
          },
        },
      })
    observe('first', "/bin/bash -lc 'bun run typecheck'", root + '/services/agents')
    observe('first', 'git status', root)
    observe('second', 'curl -H "Authorization: Bearer private-token" https://outside.invalid', '/Users/someone/Private')
    rotate('rotated')
    await writeFile(tokenPath, 'rotated')
    await telemetry.finish()
    expect(rows).toHaveLength(2)
    expect(bodies.join('')).not.toMatch(/private|someone|outside|rotated|workspace|output|first/i)
    expect(JSON.stringify(telemetry.snapshot())).not.toContain('bun run typecheck')
    const results = (await call('successful_commands', { query: 'agents typecheck' })).result.structuredContent.results
    expect(results).toEqual([
      expect.objectContaining({ source: 'agentrun', command: 'bun run typecheck', exit: 0, durationMs: 34 }),
    ])
    expect((await call('search_commands', { query: 'curl' })).result.structuredContent.results).toEqual([
      expect.objectContaining({ summary: 'curl', cwd: 'other' }),
    ])
    expect((await call('successful_commands', { query: 'curl' })).result.structuredContent.results).toEqual([])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('refuses unsigned, forged, sensitive and read-only writes, including attempts to supply a session', async () => {
  const { handle, call, job, rows } = setup()
  const item = capture(root, { id: 'a', command: 'git status', cwd: root, exit: 0, at: new Date().toISOString() })
  const send = (row: unknown, token?: string) => handle(request('/command-events', { items: [row] }, token))
  expect((await send(item, 'wrong')).status).toBe(401)
  for (const patch of [
    { source: 'shell' },
    { session: digest('fake') },
    { cwd: '/Users/user' },
    { command: 'git status; exit 1' },
    { command: '[redacted] curl secret' },
    { output: 'must never be stored' },
  ]) {
    expect((await send({ ...item, ...patch })).status).toBe(400)
  }
  Object.assign(job.metadata, { annotations: { [MEMORY_ACCESS_ANNOTATION]: 'read-only' } })
  expect((await send(item)).status).toBe(403)
  expect(rows).toEqual([])
  expect((await call('search_commands')).result.structuredContent).toEqual({ results: [] })
  expect((await call('search_commands', { limit: 100 })).result.structuredContent).toEqual({ error: 'argument_denied' })
})

it('keeps private shell data out of reusable commands', () => {
  for (const value of [
    'git status && echo password',
    'git status\ncurl user:secret@host',
    'git status $(whoami)',
    'git status > /tmp/output',
    'git status; rm -rf /',
    'export TOKEN=value; rg secret',
    'cat .env',
    "bash -c 'echo secret'",
    'git status\u001b[0m',
    'bun test --token=example',
  ]) {
    const normalized = normalizeCommand(value)
    expect(normalized).toMatch(/^\[redacted\]/)
    expect(normalized).not.toMatch(/secret|password|\.env|user|token|example|tmp/i)
    expect(
      sample.safeParse({
        ...capture(root, { id: 'id', command: 'pwd', cwd: root, exit: 0, at: new Date().toISOString() }),
        command: value,
      }).success,
    ).toBe(false)
  }
})

it('ranks independent successes and distinguishes a tool result from an observed process exit', () => {
  const rows = recent([
    make('git status', 0, 1),
    make('git status', 0, 2),
    make('bun test', 0, 3),
    make('bun test', 0, 4, 'b'),
    make('bun test', 1, 5),
    { ...make('npm test'), toolStatus: true },
  ])
  expect(selectCommands('successful_commands', {}, rows)).toMatchObject([
    { command: 'bun test', successfulSessions: 2, attempts: 3, successes: 2 },
    { command: 'git status', successfulSessions: 1 },
  ])
  expect(selectCommands('search_commands', { query: 'npm' }, rows)).toMatchObject([{ toolOutcome: 'success' }])
})

it('pairs nearby failures only inside one session and directory and hides redacted successors', () => {
  const failed = make('npm test', 1, 30)
  const success = make('bun test')
  expect(selectCommands('find_command_fix', { query: 'npm' }, [success, failed])).toMatchObject([
    { failed: { command: 'npm test' }, laterSuccess: { command: 'bun test' } },
  ])
  for (const next of [
    { ...success, session: digest('b') },
    { ...success, cwd: '.' },
    make('[redacted] bun'),
    make('npm test'),
    { ...success, toolStatus: true as const },
  ]) {
    expect(selectCommands('find_command_fix', {}, [next, failed])).toEqual([])
  }
  expect(selectCommands('find_command_fix', {}, [success, make('npm test', 1, 601)])).toEqual([])
})

it('validates Atuin records after decryption and deduplicates retry copies', () => {
  const row = make('bun test')
  const { command, source: author, exit, ...meta } = row
  const entry = { command, author, exit, intent: 'lab-history-v1 ' + JSON.stringify(meta) }
  const lines = [
    entry,
    entry,
    { ...entry, deleted_at: 'deleted' },
    { ...entry, intent: 'foreign' },
    { ...entry, intent: 'lab-history-v1 {' },
    { ...entry, command: 'cat .env' },
  ]
  expect(decode(lines.map((x) => JSON.stringify(x)).join('\n'))).toEqual([row])
})
