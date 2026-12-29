export type PullRequest = { owner: string; repo: string; number: number }

export function reviewKey(pr: PullRequest) {
  return `${pr.owner}/${pr.repo}#${pr.number}`
}

export function githubPullUrl(pr: PullRequest) {
  return `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}`
}

export function parsePullRequest(input: string): PullRequest | null {
  const text = input.trim()
  if (text.length > 2048 || /[\s\\]/.test(text)) return null
  // Only a GitHub pull request, never an arbitrary URL or an issue link.
  const match =
    /^(?:https:\/\/)?github\.com\/([^/]+)\/([^/]+)\/pull\/([1-9]\d{0,9})(?:\/(?:files|changes|commits|checks)?)?\/?(?:[?#].*)?$/i.exec(
      text,
    ) ?? /^([^/]+)\/([^/]+)#([1-9]\d{0,9})$/.exec(text)
  if (!match) return null
  const owner = match[1].toLowerCase()
  const repo = match[2].toLowerCase()
  if (
    !/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/.test(owner) ||
    !/^[a-z0-9_.-]{1,100}$/.test(repo) ||
    repo === '.' ||
    repo === '..'
  )
    return null
  return { owner, repo, number: Number(match[3]) }
}

// A tab is keyed only by its PR. A link can select a view or a comment
// without creating a second copy of the review or resetting its draft.
export type ReviewJump =
  | { kind: 'diff'; hash?: string; line?: number; side?: 'LEFT' | 'RIGHT' }
  | { kind: 'checks' }
  | { kind: 'thread' | 'comment' | 'review'; id: number }
export type ReviewLink = PullRequest & { jump?: ReviewJump }

export function parseReviewLink(input: string): ReviewLink | null {
  const pr = parsePullRequest(input)
  if (!pr) return null
  const [page, fragment = ''] = input.trim().split('#')
  const comment = /^(discussion_r|issuecomment-|pullrequestreview-)(\d{1,15})$/.exec(fragment)
  if (comment) {
    const kind = comment[1] === 'discussion_r' ? 'thread' : comment[1] === 'pullrequestreview-' ? 'review' : 'comment'
    return { ...pr, jump: { kind, id: Number(comment[2]) } }
  }
  const file = /^diff-([0-9a-f]{64})(?:([RL])([1-9]\d{0,8})(?:-[LR]?\d+)?)?$/.exec(fragment)
  if (file)
    return {
      ...pr,
      jump: {
        kind: 'diff',
        hash: file[1],
        side: file[2] === 'L' ? 'LEFT' : 'RIGHT',
        line: file[3] ? Number(file[3]) : undefined,
      },
    }
  const path = page.split('?')[0]
  if (/\/(?:changes|files)\/?$/.test(path)) return { ...pr, jump: { kind: 'diff' } }
  if (/\/checks\/?$/.test(path)) return { ...pr, jump: { kind: 'checks' } }
  return pr
}

export async function diffAnchor(path: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(path))
  return Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, '0')).join('')
}
