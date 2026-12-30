import { expect, test } from 'bun:test'
import { codexActivityTitle, groupCodexActivity } from './codex-activity'

test('keeps image generation and its preview outside collapsed tool groups', () => {
  const groups = groupCodexActivity([
    { id: 'tool', kind: 'tool-call' },
    { id: 'generating', kind: 'tool-call', imageGeneration: { status: 'generating' } },
    { id: 'image', kind: 'tool-output', imageGeneration: { status: 'completed', path: '/workspace/cat.png' } },
    { id: 'answer', kind: 'assistant-text' },
  ])
  expect(groups.map((group) => group.activity)).toEqual([true, false, false, false])
})

test('keeps subagent activity together and separate from commands and messages', () => {
  const subagent = { action: 'wait', status: 'completed', prompt: '', model: '', agents: [] }
  const groups = groupCodexActivity([
    { kind: 'tool-call', id: 'command' },
    { kind: 'tool-call', id: 'sub1', subagent },
    { kind: 'tool-output', id: 'sub2', subagent },
    { kind: 'assistant-text', id: 'comment' },
    { kind: 'tool-output', id: 'sub3', subagent },
    { kind: 'tool-output', id: 'output' },
  ])
  expect(groups.map((group) => group.subagents?.map((item) => item.id) ?? group.id)).toEqual([
    'command',
    ['sub1', 'sub2'],
    'comment',
    ['sub3'],
    'output',
  ])
  expect(groups.map((group) => group.activity)).toEqual([true, false, false, false, true])
})

test('distinguishes a command, progress and results without rekeying streamed rows', () => {
  const call = { id: 'check', kind: 'tool-call' as const, text: 'bun test' }
  const message = { id: 'update', kind: 'assistant-text' as const }
  const progress = { id: call.id, kind: 'tool-output' as const, text: 'Checking' }
  const result = { ...progress, text: 'Done' }
  const groups = groupCodexActivity([call, message, progress, result])
  const keys = groups.flatMap((group) => group.items.map((row) => row.rowKey))
  expect(new Set(keys).size).toBe(4)
  const updated = groupCodexActivity([
    { id: 'earlier', kind: 'user-message' },
    call,
    message,
    { ...progress, text: 'Checking types' },
    result,
  ])
  expect(updated.flatMap((group) => group.items.map((row) => row.rowKey)).slice(1)).toEqual(keys)
})

test('groups adjacent tools without moving messages, approvals, or errors', () => {
  const groups = groupCodexActivity([
    { id: 'intro', kind: 'assistant-text' },
    { id: 'read', kind: 'tool-call' },
    { id: 'output', kind: 'tool-output' },
    { id: 'approval', kind: 'approval' },
    { id: 'edit', kind: 'file-diff' },
    { id: 'error', kind: 'error' },
    { id: 'answer', kind: 'assistant-text' },
    { id: 'user', kind: 'user-message' },
  ])
  expect(groups.map((group) => group.items.map((item) => item.id))).toEqual([
    ['intro'],
    ['read', 'output'],
    ['approval'],
    ['edit'],
    ['error'],
    ['answer'],
    ['user'],
  ])
  expect(groups.map((group) => group.activity)).toEqual([false, true, false, true, false, false, false])
})

test('labels commands from actual content while preserving unknown tool names and output', () => {
  expect(codexActivityTitle('tool-call', "/bin/bash -lc 'cat /workspace/AGENTS.md'")).toEqual({
    text: 'Read AGENTS.md',
    icon: 'file',
  })
  expect(codexActivityTitle('tool-call', 'cat file && git status').text).toBe('Ran cat file && git status')
  expect(codexActivityTitle('tool-call', 'rg -n leadership services/tengri').icon).toBe('search')
  expect(codexActivityTitle('tool-call', 'browser/open').text).toBe('browser/open')
  expect(codexActivityTitle('tool-output', 'for (const failure of [\n  ...\n]')).toEqual({
    text: 'for (const failure of [',
    icon: 'terminal',
  })
})

test('GitHub activity labels identify both the action and its target', () => {
  expect(codexActivityTitle('tool-call', 'codex_apps/github.create_branch · codex/ui').text).toBe(
    'GitHub · Create branch · codex/ui',
  )
})

test('keeps status glyphs in expanded output while using plain summary labels', () => {
  expect(codexActivityTitle('tool-output', '✓ Terminal resize\n✓ Window drag').text).toBe('Terminal resize')
  expect(codexActivityTitle('tool-output', '✔ Completed').text).toBe('Completed')
})
