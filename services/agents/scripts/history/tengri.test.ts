import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { digest } from '@proompteng/agent-contracts/src/command-history'
import { afterEach, expect, it, vi } from 'vitest'
import type { Example } from '../../src/command-history/model'
import { formatPicker } from './picker'
import { picker, publish, withRelay } from './tengri'

vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  readdir: async () => [
    'identity.pem',
    '00000000-0000-4000-8000-000000000001.json',
    '00000000-0000-4000-8000-000000000002.json',
  ],
  lstat: async (path: string) => ({ isFile: () => true, mtimeMs: path.endsWith('2.json') ? 2 : 1 }),
}))

afterEach(() => vi.restoreAllMocks())

const writer = {
  name: 'record_commands',
  annotations: { readOnlyHint: false },
  inputSchema: { type: 'object' as const },
}

it('can discover history after another connection fails, without resending a failed operation', async () => {
  const connect = vi
    .spyOn(Client.prototype, 'connect')
    .mockResolvedValue(undefined)
    .mockRejectedValueOnce(new Error('timed out'))
  vi.spyOn(Client.prototype, 'listTools').mockResolvedValue({ tools: [writer] })
  const close = vi.spyOn(Client.prototype, 'close').mockResolvedValue(undefined)
  const action = vi.fn(async () => 17)
  expect(await withRelay('record_commands', action)).toBe(17)
  expect(action).toHaveBeenCalledTimes(1)
  expect(close).toHaveBeenCalledTimes(2)
  const uncertain = vi.fn(async () => {
    throw new Error('unconfirmed')
  })
  await expect(withRelay('record_commands', uncertain)).rejects.toThrow('unconfirmed')
  expect(uncertain).toHaveBeenCalledTimes(1)
  expect(connect).toHaveBeenCalledTimes(3)
})

it('reports unavailable connections without using an unconfirmed grant', async () => {
  vi.spyOn(Client.prototype, 'connect').mockRejectedValue(new Error('unavailable'))
  vi.spyOn(Client.prototype, 'close').mockResolvedValue(undefined)
  const action = vi.fn()
  await expect(withRelay('record_commands', action)).rejects.toThrow('Could not inspect')
  expect(action).not.toHaveBeenCalled()
})

const row: Example = {
  id: digest('test'),
  session: digest('workspace session'),
  source: 'tengri-codex',
  at: '2026-11-20T16:15:00.000Z',
  command: 'git --version',
  cwd: '.',
  exit: 0,
  durationMs: 10,
}

it('publishes guest entries with a stable identity and no transferable authority', async () => {
  const call = vi.fn(async () => ({ added: 1 }))
  expect(await publish(call, [row])).toBe(1)
  const { source, ...item } = row
  expect(call).toHaveBeenCalledWith({ items: [{ ...item, kind: 'codex' }] })
  expect(source).toBe('tengri-codex')
  await expect(publish(call, [{ ...row, source: 'agentrun' }])).rejects.toThrow()
  expect(call).toHaveBeenCalledTimes(1)
  await expect(publish(async () => ({}), [row])).rejects.toThrow()
})

it('keeps activity searchable without a shell command field', async () => {
  const entry = { source: 'agentrun-google', at: row.at, exit: 0, summary: 'uv run' }
  const results = [row]
  const output = await picker(async () => ({ results, activity: [entry] }))
  const [editable, readOnly] = output.split('\0')
  expect(editable.split('\t')).toHaveLength(4)
  expect(readOnly.split('\t')).toEqual([row.at, 'agentrun-google', '0  [summary] uv run  16:15:00 UTC'])
  for (const summary of ['git\tstatus', 'curl | git\n', 'git status; whoami', 'unknown']) {
    expect(() => formatPicker({ results, activity: [{ ...entry, summary }] })).toThrow()
  }
})

it('renders only validated full commands and never includes metadata in the editable command', async () => {
  const output = await picker(async () => ({ results: [row, { ...row, command: '[redacted] git' }], activity: [] }))
  expect(output).toBe('2026-11-20 16:15:00\ttengri-codex\t0\tgit --version\0')
  await expect(picker(async () => ({ results: [{ ...row, command: 'pwd\nwhoami' }], activity: [] }))).rejects.toThrow()
  await expect(picker(async () => ({ results: [{ ...row, source: 'attacker\tcmd' }], activity: [] }))).rejects.toThrow()
})
