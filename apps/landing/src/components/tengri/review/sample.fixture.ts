// Small API responses shared by parser and desktop tests. No live GitHub access.
import type { PullRequest } from '@/lib/tengri/review-target'
import type { ReviewPart, ReviewData } from '@/lib/tengri/review-api'

export const pr: PullRequest = { owner: 'studio', repo: 'sunrise', number: 42 }
export const baseSha = 'a'.repeat(40)
export const headSha = 'b'.repeat(40)
export const fileSha = 'c'.repeat(40)
const now = '2026-01-09T10:00:00Z'
const author = { id: 100, login: 'author' }
const teammate = { id: 101, login: 'teammate' }
const bot = { id: 102, login: 'review-agent[bot]', type: 'Bot' }
const repo = { full_name: 'studio/sunrise' }

export function fixture() {
  const source = '// first\n// second\n// third\nexport const width = 20\nexport const height = 10\n// last\n'
  const data: { [K in ReviewPart]: ReviewData<K> } = {
    pull: {
      id: 4242,
      number: 42,
      title: 'Keep the horizon level',
      state: 'open',
      draft: false,
      user: author,
      created_at: now,
      updated_at: now,
      body: '## Summary\n\nAdjust the horizon in **landscape** mode.\n\n- Change width\n- Verify alignment\n\n[Companion](https://github.com/studio/sunrise/pull/51)',
      base: { ref: 'main', sha: baseSha, repo },
      head: { ref: 'fix/landscape', sha: headSha, repo },
      additions: 3,
      deletions: 1,
      changed_files: 2,
      labels: [{ name: 'view', color: '88bbff' }],
      requested_reviewers: [],
      requested_teams: [],
    },
    issue: { reactions: { '+1': 3 } },
    timeline: [
      { id: 201, event: 'reviewed', state: 'approved', user: teammate, submitted_at: now },
      {
        id: 202,
        event: 'commented',
        body: '<!-- bot metadata -->\nVerified **alignment**',
        user: bot,
        created_at: now,
      },
      { id: 203, event: 'commented', body: 'Ready for another look', user: teammate, created_at: now },
      { event: 'committed', sha: headSha, message: 'Adjust width\n\nLonger explanation', author: { date: now } },
    ],
    comments: [
      {
        id: 301,
        user: teammate,
        path: 'src/view.ts',
        body: 'Should we preserve height?',
        side: 'RIGHT',
        line: 5,
        created_at: now,
        commit_id: headSha,
      },
      {
        id: 302,
        in_reply_to_id: 301,
        user: author,
        path: 'src/view.ts',
        body: 'Yes, keeping it unchanged.',
        side: 'RIGHT',
        line: 5,
        created_at: now,
        commit_id: headSha,
      },
    ],
    checks: {
      total_count: 1,
      check_runs: [
        {
          id: 1,
          name: 'Desktop tests',
          status: 'completed',
          conclusion: 'failure',
          html_url: 'https://github.com/studio/sunrise/actions/runs/10',
        },
      ],
    },
    statuses: {
      total_count: 1,
      statuses: [{ id: 1, context: 'Types', state: 'success', target_url: 'https://example.org/types' }],
    },
    files: [
      {
        filename: 'src/view.ts',
        sha: fileSha,
        status: 'modified',
        patch:
          '@@ -3,2 +3,3 @@\n // third\n-export const width = 10\n+export const width = 20\n+export const height = 10',
        additions: 2,
        deletions: 1,
      },
      {
        filename: 'README.md',
        sha: 'd'.repeat(40),
        status: 'added',
        patch: '@@ -0,0 +1 @@\n+Landscape',
        additions: 1,
        deletions: 0,
      },
    ],
    blob: { sha: fileSha, encoding: 'base64', size: source.length, content: btoa(source) },
    labels: [
      { name: 'view', color: '88bbff' },
      { name: 'needs a test', color: 'ffddaa' },
    ],
    stack: [
      {
        number: 51,
        title: 'Follow-up',
        head: { ref: 'fix/tests', sha: fileSha, repo },
        base: { ref: 'fix/landscape', sha: headSha, repo },
      },
    ],
  }
  return data
}
