import { parseAppAddress, type AppPreviewTarget } from '@/lib/tengri/app-preview'
import { parseReviewLink, type PullRequest } from '@/lib/tengri/review-target'

export type WorkspaceTab = 'start' | 'app' | 'terminal' | 'chat' | 'page' | 'files' | 'browser' | 'review'
export type SideTool = Exclude<WorkspaceTab, 'start' | 'app' | 'review'>
export type BrowserNavigation = { id: string; url: string }

type Destination =
  | { kind: 'review'; pr: PullRequest }
  | { kind: 'app'; target: AppPreviewTarget }
  | { kind: 'browser'; url: string }
  | { kind: 'file'; query: string }
  | { kind: 'invalid' }

// Local addresses always use a signed app lease. Only an explicit user
// submission can navigate the workspace browser. Never send URL queries
// or credentials to file search.
export function workspaceDestination(input: string): Destination {
  const value = input.trim()
  const invalid = { kind: 'invalid' } as const
  if (
    value.length > 4096 ||
    value.includes('\\') ||
    Array.from(value).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
  )
    return invalid
  const target = parseAppAddress(value)
  if (target) return { kind: 'app', target }
  const pr = parseReviewLink(value)
  if (pr) return { kind: 'review', pr }
  if (/^(\d+([/?#]|$)|localhost([:/?#]|$)|127\.|\/\/)/i.test(value)) return invalid
  if (
    /^https?:\/\//i.test(value) ||
    /^(?:[\w-]+\.)+(?:com|org|net|dev|ai|co|io|app|site|design|edu|gov|me|xyz)(?::\d+)?(?:[/?#]|$)/i.test(value)
  ) {
    const url = URL.parse(/^https?:/i.test(value) ? value : 'https://' + value)
    if (!url || url.href.length > 4096 || url.username || url.password || !/^https?:$/.test(url.protocol))
      return invalid
    const host = url.hostname.toLowerCase().replace(/\.$/, '')
    if (
      !host ||
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      /^\d+(\.\d+){3}$/.test(host) ||
      host.startsWith('[')
    )
      return invalid
    return { kind: 'browser', url: url.href }
  }
  if (/^[a-z][a-z\d+.-]*:|[?#@]/i.test(value)) return invalid
  return { kind: 'file', query: value.split('/').filter(Boolean).at(-1) ?? '' }
}

export function pagePath(title: string) {
  const base = title.trim().replace(/\.md$/i, '').trim()
  if (
    !base ||
    base.startsWith('.') ||
    /[\\/]/.test(base) ||
    Array.from(base).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) ||
    new TextEncoder().encode(base).length > 240
  )
    return null
  return '/workspace/' + base + '.md'
}
