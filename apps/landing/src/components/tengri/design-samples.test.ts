import { afterEach, expect, test } from 'bun:test'
import { type DesignSamples, loadDesignSamples, hasDesignSamples, sampleResponse } from './design-samples'

const agentId = 'demo'
const examples: DesignSamples = {
  results: {
    'list-threads': { threads: [{ id: 'sample' }], nextCursor: null },
    'list-files': { entries: [], path: '/workspace' },
    'sleep-agent': { unexpected: true },
  },
  histories: { sample: '{"type":"complete"}\n' },
}
const local = new Response(null, { headers: { 'X-Tengri-Development-Preview': '1' } })

afterEach(() => loadDesignSamples(new Response()))

test('only the marked development snapshot can serve samples for its own workspace', async () => {
  const request = { action: 'list-threads', agentId, archived: false } as const
  loadDesignSamples(new Response(), agentId, examples)
  expect(sampleResponse(request)).toBeUndefined()
  loadDesignSamples(local, agentId, examples)
  expect(hasDesignSamples(agentId)).toBe(true)
  expect(hasDesignSamples('other')).toBe(false)
  expect(await sampleResponse(request)?.json()).toEqual({ result: examples.results['list-threads'] })
  expect(sampleResponse({ ...request, agentId: 'other' })).toBeUndefined()
  expect(sampleResponse({ ...request, archived: true })).toBeUndefined()
  expect(sampleResponse({ ...request, cursor: 'page2' })).toBeUndefined()
  loadDesignSamples(new Response())
  expect(hasDesignSamples()).toBe(false)
  expect(sampleResponse(request)).toBeUndefined()
})

test('returns fresh streams, only matches known sample threads and leaves mutations alone', async () => {
  loadDesignSamples(local, agentId, examples)
  const history = { action: 'resume-thread', agentId, threadId: 'sample' } as const
  const first = sampleResponse(history)
  expect(first?.headers.get('Content-Type')).toContain('application/x-ndjson')
  expect(await first?.text()).toBe(examples.histories.sample)
  expect(await sampleResponse(history)?.text()).toBe(examples.histories.sample)
  expect(sampleResponse({ ...history, threadId: 'unknown' })).toBeUndefined()
  expect(sampleResponse({ action: 'list-files', agentId, path: '/workspace' })).toBeDefined()
  expect(sampleResponse({ action: 'list-files', agentId, path: '/workspace/app' })).toBeUndefined()
  expect(sampleResponse({ action: 'sleep-agent', agentId, workspaceUid: 'demo' })).toBeUndefined()
})
