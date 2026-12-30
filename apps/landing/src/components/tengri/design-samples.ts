import type { TengriAction } from '@/lib/tengri/types'

// Only the local development server supplies an in-memory sample catalog.
// The isolated browser cannot POST, including to a local mock endpoint.
export type DesignSamples = {
  results: Partial<Record<TengriAction['action'], unknown>>
  histories: Record<string, string>
}
let designSamples: (DesignSamples & { agentId: string }) | undefined

export function loadDesignSamples(response: Response, agentId?: string, samples?: DesignSamples) {
  designSamples =
    response.headers.get('X-Tengri-Development-Preview') === '1' && samples && agentId
      ? { ...samples, agentId }
      : undefined
}

export function hasDesignSamples(agentId?: string) {
  return !!designSamples && (!agentId || designSamples.agentId === agentId)
}

export function sampleResponse(action: TengriAction) {
  if (!designSamples || !('agentId' in action) || action.agentId !== designSamples.agentId) return
  switch (action.action) {
    case 'resume-thread': {
      const history = designSamples.histories[action.threadId]
      if (typeof history === 'string')
        return new Response(history, { headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' } })
      return
    }
    case 'list-threads':
      if (action.archived || action.cursor) return
      break
    case 'list-files':
      if (action.path !== '/workspace') return
      break
    case 'codex-models':
      if (action.cursor) return
      break
    case 'codex-account':
    case 'codex-login-status':
    case 'active-codex-runs':
    case 'workspace-versions':
    case 'find-preview-apps':
      break
    default:
      return
  }
  if (Object.hasOwn(designSamples.results, action.action))
    return Response.json({ result: designSamples.results[action.action] })
}
