import { describe, expect, it } from 'vitest'
import { pathRisk, requiredReviewers, reviewPlan, type ReviewTarget } from './risk-policy'

const target: ReviewTarget = {
  baseSha: 'c'.repeat(40),
  headSha: 'a'.repeat(40),
  changedFiles: 1,
  additions: 1,
  deletions: 1,
}
const file = {
  filename: 'src/calculator.ts',
  status: 'modified',
  additions: 1,
  deletions: 1,
  patch: '@@ -19,2 +44,2 @@ method\n unchanged\n-old\n+new',
}
const compare = (files: unknown[]) => ({ base_commit: { sha: target.baseSha }, files })

describe('review depth', () => {
  it.each([
    ['docs/guide.md', 'low'],
    ['apps/ui/src/view.test.tsx', 'low'],
    ['scripts/test_math.py', 'low'],
    ['apps/web/src/index.ts', 'medium'],
    ['requirements.txt', 'medium'],
    ['server.py', 'medium'],
    ['services/bayn/src/execution/send.test.ts', 'high'],
    ['database/migrations/v1.sql', 'high'],
    ['argocd/applications/service/deployment.yaml', 'high'],
    ['packages/trading/broker.go', 'high'],
    ['.github/workflows/publish.yml', 'critical'],
    ['apps/froussard/src/approvals/owner.ts', 'critical'],
    ['apps/froussard/src/services/github/reviews.ts', 'critical'],
    ['services/api/src/auth.ts', 'critical'],
    ['policies/RBAC.yaml', 'critical'],
    ['.env.production', 'critical'],
    ['docs/CODEOWNERS', 'critical'],
    ['services/bayn/src/execution/capital-constraints.ts', 'critical'],
    ['AGENTS.md', 'critical'],
  ])('assigns %s a minimum of %s', (path, risk) => expect(pathRisk(path)).toBe(risk))

  it('adds specialists in order', () => {
    expect(requiredReviewers('low')).toEqual([])
    expect(requiredReviewers('medium')).toEqual(['correctness'])
    expect(requiredReviewers('high')).toEqual(['correctness', 'reliability'])
    expect(requiredReviewers('critical')).toEqual(['correctness', 'reliability', 'adversarial'])
  })

  it('keeps the higher risk on both sides of a rename, including a rename without edits', () => {
    const renamed = { filename: 'docs/example.md', status: 'renamed', additions: 0, deletions: 0 }
    const next = { ...target, additions: 0, deletions: 0 }
    expect(reviewPlan(next, compare([renamed]))).toBeNull()
    expect(reviewPlan(next, compare([{ ...renamed, previous_filename: 'infra/rbac.yaml' }]))?.risk).toBe('critical')
    expect(
      reviewPlan(next, compare([{ ...renamed, filename: 'infra/prod.yaml', previous_filename: 'abc.md' }]))?.risk,
    ).toBe('high')
  })

  it('keeps every text patch and the highest path risk when GitHub reports a file with no text changes', () => {
    const image = { filename: 'infra/logo.png', status: 'modified', additions: 0, deletions: 0 }
    const mixed = { ...target, changedFiles: 2 }
    const plan = reviewPlan(mixed, compare([image, file]))
    expect(plan?.risk).toBe('high')
    expect(plan?.noTextDiff).toEqual([image.filename])
    expect(plan?.batches.flat().map((item) => item.filename)).toEqual([file.filename])
    expect(reviewPlan(mixed, compare([{ ...image, additions: 1 }, file]))).toBeNull()
    expect(reviewPlan({ ...mixed, additions: 2 }, compare([{ ...image, additions: 1 }, file]))).toBeNull()
    expect(reviewPlan(mixed, compare([image, { ...file, patch: undefined }]))).toBeNull()
    expect(reviewPlan(mixed, compare([{ ...image, patch: 'invalid' }, file]))).toBeNull()
  })

  it('schedules no inference batches when GitHub supplies only zero-line assets', () => {
    const asset = { filename: 'docs/image.png', status: 'added', additions: 0, deletions: 0 }
    expect(reviewPlan({ ...target, additions: 0, deletions: 0 }, compare([asset]))).toEqual({
      risk: 'medium',
      noTextDiff: [asset.filename],
      batches: [],
    })
  })

  it('validates the full comparison before exempting documentation', () => {
    const docs = { ...file, filename: 'docs/readme.md' }
    expect(reviewPlan(target, compare([docs]))).toEqual({ risk: 'low', noTextDiff: [], batches: [] })
    expect(reviewPlan(target, compare([{ ...docs, patch: undefined }]))).toBeNull()
    expect(reviewPlan({ ...target, changedFiles: 2 }, compare([docs]))).toBeNull()
  })

  it('rejects a different base, duplicates, omitted or inconsistent totals and invalid hunks', () => {
    expect(reviewPlan(target, { ...compare([file]), base_commit: { sha: 'wrong' } })).toBeNull()
    expect(reviewPlan({ ...target, changedFiles: 2, additions: 2, deletions: 2 }, compare([file, file]))).toBeNull()
    expect(reviewPlan({ ...target, additions: 2 }, compare([file]))).toBeNull()
    for (const patch of [
      undefined,
      '',
      'not a diff',
      '@@ missing @@\n-one\n+two',
      '@@ -1 +1 @@\n+one',
      '@@ -1 +1 @@\n-old\n+new\n+extra',
    ]) {
      expect(reviewPlan(target, compare([{ ...file, patch }]))).toBeNull()
    }
    expect(reviewPlan(target, compare([{ ...file, status: 'unknown' }]))).toBeNull()
    expect(reviewPlan(target, {})).toBeNull()
  })

  it('packs whole files in bounded requests and keeps the highest risk across all batches', () => {
    const first = { ...file, patch: file.patch + 'x'.repeat(110000) }
    const second = { ...first, filename: 'src/auth.ts' }
    const plan = reviewPlan({ ...target, changedFiles: 2, additions: 2, deletions: 2 }, compare([first, second]))
    expect(plan?.risk).toBe('critical')
    expect(plan?.batches.map((batch) => batch.map((f) => f.filename))).toEqual([[first.filename], [second.filename]])
    expect(reviewPlan(target, compare([{ ...first, patch: file.patch + 'y'.repeat(210000) }]))).toBeNull()
  })
})
