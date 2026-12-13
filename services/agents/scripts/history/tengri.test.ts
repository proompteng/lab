import { digest } from '@proompteng/agent-contracts/src/command-history'
import { expect, it, vi } from 'vitest'
import type { Example } from '../../src/command-history/model'
import { formatPicker } from './picker'
import { picker, publish } from './tengri'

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
