import {
  parseRepoContextInput,
  type AgentsMemoryNoteRecord,
  type ResolvedRepoContextInput,
} from '@proompteng/agent-contracts'
import { describe, expect, it, vi } from 'vitest'

import { retrieveRepoContext } from './repo-context'
import type { MemoryRetrievalResult } from './memory-notes-store'

const commit = 'a'.repeat(40)
const readyMemory = (memories: AgentsMemoryNoteRecord[]): MemoryRetrievalResult => ({
  memories,
  status: { state: 'ready', canonical: 'ready', knowledge: 'ready' },
})
const degradedMemory = (
  memories: AgentsMemoryNoteRecord[],
  message = 'Hindsight recall timed out; returning canonical memory notes only.',
): MemoryRetrievalResult => ({
  memories,
  status: { state: 'degraded', canonical: 'ready', knowledge: 'degraded', message },
})
const input = (overrides: Partial<ResolvedRepoContextInput> = {}): ResolvedRepoContextInput => ({
  query: 'MCTS candidate expression metrics',
  repository: 'proompteng/lab',
  expectedCommit: commit,
  limit: 3,
  maxBytes: 20_000,
  ...overrides,
})
const hit = (
  path = 'services/agents/src/server/memory-notes-store.ts',
  snippet = 'export const retrieve = () => memories',
) => ({
  repository: 'proompteng/lab',
  ref: 'main',
  commit,
  contentHash: 'b'.repeat(64),
  path,
  startLine: 1,
  endLine: 20,
  snippet,
  degradation: null,
})
const code = (items: unknown[] = [hit()]) =>
  Response.json({ ok: true, indexHealth: { status: 'ok', indexedCommit: commit }, items })
const note = (content = 'MCTS candidates must bind one design and its metrics.'): AgentsMemoryNoteRecord => ({
  id: 'test-note',
  namespace: 'test',
  content,
  summary: 'MCTS candidate evidence binding',
  tags: ['mcts'],
  metadata: { repository: 'proompteng/lab', commit: 'c'.repeat(40), noteModel: 'qwen38-flamingo' },
  createdAt: '2026-11-10T00:00:00Z',
  retiredAt: null,
  retirementReason: null,
  replacementId: null,
})

describe('repository context', () => {
  it('combines current code with historical note provenance and distinct source paths', async () => {
    const retrieve = vi.fn(async () => readyMemory([note()]))
    const fetch = vi.fn(async () => code([hit(), hit(), hit('docs/agents/memory-notes.md')]))
    const result = await retrieveRepoContext(input(), { retrieve }, { fetch })
    expect(result.snapshotVerified).toBe(true)
    expect(result.indexedCommit).toBe(commit)
    expect(result.code).toMatchObject({
      state: 'ready',
      items: [{ path: 'services/agents/src/server/memory-notes-store.ts' }, { path: 'docs/agents/memory-notes.md' }],
    })
    expect(result.memory).toMatchObject({
      state: 'ready',
      items: [{ id: 'test-note', commit: 'c'.repeat(40), createdAt: '2026-11-10T00:00:00Z' }],
    })
    expect(retrieve).toHaveBeenCalledWith(
      expect.objectContaining({ repository: 'proompteng/lab', limit: 3 }),
      expect.any(AbortSignal),
      { readOnly: false, deadlineMs: 15_000 },
    )
  })

  it('withholds stale code without hiding usable notes', async () => {
    const result = await retrieveRepoContext(
      input({ expectedCommit: 'd'.repeat(40) }),
      { retrieve: async () => readyMemory([note()]) },
      { fetch: async () => code() },
    )
    expect(result.snapshotVerified).toBe(false)
    expect(result.code).toMatchObject({ state: 'stale', items: [] })
    expect(result.memory.state).toBe('ready')
  })

  it('does not claim snapshot verification when no checkout commit is supplied', async () => {
    const result = await retrieveRepoContext(
      input({ expectedCommit: undefined }),
      { retrieve: async () => readyMemory([]) },
      { fetch: async () => code([]) },
    )
    expect(result.code).toMatchObject({ state: 'ready', items: [] })
    expect(result.snapshotVerified).toBe(false)
  })

  it('distinguishes unavailable sources from an empty successful search', async () => {
    const failed = await retrieveRepoContext(
      input(),
      {
        retrieve: async () => {
          throw new Error('memory database unavailable')
        },
      },
      { fetch: async () => Response.json({ ok: false, error: 'Atlas is building' }, { status: 503 }) },
    )
    expect(failed.code).toMatchObject({ state: 'unavailable', message: 'Atlas is building' })
    expect(failed.memory).toMatchObject({ state: 'unavailable', message: 'memory database unavailable' })
    const empty = await retrieveRepoContext(
      input(),
      { retrieve: async () => readyMemory([]) },
      { fetch: async () => code([]) },
    )
    expect(empty.code).toMatchObject({ state: 'ready', items: [] })
    expect(empty.memory).toMatchObject({ state: 'ready', items: [] })
  })

  it('preserves canonical memory notes with explicit degraded status and output fitting when Hindsight stalls', async () => {
    const long = 'canonical-evidence 🦊 '.repeat(5_000)
    const result = await retrieveRepoContext(
      input({ maxBytes: 4096 }),
      { retrieve: async () => degradedMemory([note(long), note(long)]) },
      { fetch: async () => code() },
    )
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(4096)
    expect(result.snapshotVerified).toBe(true)
    expect(result.code.state).toBe('ready')
    expect(result.memory).toMatchObject({
      state: 'degraded',
      message: 'Hindsight recall timed out; returning canonical memory notes only.',
    })
    if (result.memory.state !== 'degraded') throw new Error('expected degraded memory')
    expect(result.memory.items.length).toBeGreaterThanOrEqual(1)
    expect(result.memory.items[0]).toMatchObject({ id: 'test-note', commit: 'c'.repeat(40), truncated: true })
  })

  it('propagates caller cancellation instead of synthesizing an ok response', async () => {
    const controller = new AbortController()
    let memorySignal: AbortSignal | undefined
    const pending = retrieveRepoContext(
      input(),
      {
        retrieve: async (_input, signal) => {
          memorySignal = signal
          return new Promise(() => undefined)
        },
      },
      {
        fetch: async (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
          }),
        signal: controller.signal,
      },
    )
    controller.abort(new Error('http client cancelled'))
    await expect(pending).rejects.toThrow('http client cancelled')
    expect(memorySignal?.aborted).toBe(true)
  })

  it('preserves code results during a memory outage', async () => {
    const result = await retrieveRepoContext(
      input(),
      {
        retrieve: async () => {
          throw new Error('embedding timeout')
        },
      },
      { fetch: async () => code() },
    )
    expect(result.code.state).toBe('ready')
    expect(result.memory).toMatchObject({ state: 'unavailable', message: 'embedding timeout' })
  })

  it('returns usable code before the client deadline when memory stalls and aborts the memory request', async () => {
    vi.useFakeTimers()
    try {
      let memorySignal: AbortSignal | undefined
      const pending = retrieveRepoContext(
        input(),
        {
          retrieve: async (_input, signal) => {
            memorySignal = signal
            return new Promise(() => undefined)
          },
        },
        { fetch: async () => code() },
      )
      await vi.advanceTimersByTimeAsync(15_000)
      const result = await pending
      expect(result.code.state).toBe('ready')
      expect(result.snapshotVerified).toBe(true)
      expect(result.memory).toMatchObject({
        state: 'unavailable',
        message: 'Memory retrieval exceeded its 15000ms deadline.',
      })
      expect(memorySignal?.aborted).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    { ...hit(), repository: 'other/repo' },
    { ...hit(), commit: 'd'.repeat(40) },
    { ...hit(), contentHash: 'missing' },
    { ...hit(), degradation: 'semantic retrieval unavailable' },
    { ...hit(), path: '../outside-repository' },
  ])('rejects inconsistent or degraded source evidence', async (item) => {
    const result = await retrieveRepoContext(
      input(),
      { retrieve: async () => readyMemory([]) },
      { fetch: async () => code([item]) },
    )
    expect(result.code).toMatchObject({ state: 'degraded', items: [], omitted: 0 })
    expect(result.snapshotVerified).toBe(false)
  })

  it('bounds generated schemas and Unicode note content without losing source identity', async () => {
    const long = '源コード 🦊 '.repeat(10_000)
    const result = await retrieveRepoContext(
      input({ maxBytes: 4096 }),
      { retrieve: async () => readyMemory([note(long), note(long)]) },
      { fetch: async () => code([hit('schemas/generated.json', long), hit('services/source.ts', long)]) },
    )
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(4096)
    expect(result.snapshotVerified).toBe(true)
    if (result.code.state !== 'ready' || result.memory.state !== 'ready') throw new Error('sources failed')
    for (const item of [...result.code.items, ...result.memory.items]) {
      expect(item.truncated).toBe(true)
      expect(item.excerpt).not.toContain('\ufffd')
    }
    expect(result.code.items[0]).toMatchObject({ path: 'schemas/generated.json', commit, contentHash: 'b'.repeat(64) })
  })

  it.each([
    { expectedCommit: 42 },
    { expectedCommit: '' },
    { expectedCommit: 'short' },
    { pathPrefix: '../secrets' },
    { maxBytes: 100 },
    { limit: 11 },
  ])('rejects invalid request boundaries', (bad) => {
    expect(parseRepoContextInput({ query: 'lookup', ...bad }).ok).toBe(false)
  })
})
