import { Schema } from 'effect'

export const riskLevels = ['low', 'medium', 'high', 'critical'] as const
export type Risk = (typeof riskLevels)[number]
export const reviewers = ['correctness', 'reliability', 'adversarial'] as const
export type Reviewer = (typeof reviewers)[number]
export const higherRisk = (a: Risk, b: Risk): Risk => (riskLevels.indexOf(a) >= riskLevels.indexOf(b) ? a : b)
export const requiredReviewers = (risk: Risk) => reviewers.slice(0, riskLevels.indexOf(risk))

const policy: readonly [RegExp, Risk][] = [
  [/(?:^|\/)(?:AGENTS\.md|CODEOWNERS|\.env(?:\..*)?|[^/]+\.(?:pem|key))$/i, 'critical'],
  [
    /^(?:\.github\/(?:workflows|actions)\/|\.github\/CODEOWNERS$|apps\/froussard\/src\/(?:approval|services\/github|webhooks\/github)|argocd\/applications\/froussard\/)/i,
    'critical',
  ],
  [
    /(?:^|[./_-])(?:secrets?|sealedsecrets?|credentials?|rbac|iam|permissions?|authority|capital|access-control|risk-limits?|auth|authz|authentication|authorization|serviceaccounts?|rolebindings?)(?:$|[./_-])/i,
    'critical',
  ],
  [
    /^(?:argocd|infra|infrastructure|terraform|nix|kubernetes|charts|ansible|pulumi)\/|\.(?:tf|tfvars|sql)$|(?:^|\/)(?:migrations?|ledger|execution|reconciliation|broker|accounting|payments?|settlement|trading)(?:[./_-]|$)/i,
    'high',
  ],
  [/^services\/(?:bayn|torghut)\/(?:src|app|config)\//i, 'high'],
  [/\.(?:md|rst)$|\.(?:spec|test)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]+\.py$/i, 'low'],
]

export const pathRisk = (path: string): Risk => policy.find(([pattern]) => pattern.test(path))?.[1] ?? 'medium'

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const FileChange = Schema.Struct({
  filename: Schema.NonEmptyString,
  previous_filename: Schema.optional(Schema.NonEmptyString),
  status: Schema.Literals(['added', 'modified', 'removed', 'renamed', 'copied', 'changed']),
  additions: Count,
  deletions: Count,
  patch: Schema.optional(Schema.String),
})
const Comparison = Schema.Struct({
  base_commit: Schema.Struct({ sha: Schema.String }),
  files: Schema.Array(FileChange),
})

export interface ReviewTarget {
  headSha: string
  baseSha: string
  changedFiles: number
  additions: number
  deletions: number
}

export const sameTarget = (a: ReviewTarget, b: ReviewTarget) =>
  a.headSha === b.headSha &&
  a.baseSha === b.baseSha &&
  a.changedFiles === b.changedFiles &&
  a.additions === b.additions &&
  a.deletions === b.deletions

export type ReviewFile = typeof FileChange.Type
const maxBatchBytes = 192 * 1024
const maxReviewBytes = 1024 * 1024

const numberPatch = (file: ReviewFile) => {
  if (file.additions + file.deletions === 0) return file.patch ? null : ''
  if (!file.patch?.startsWith('@@ ')) return null
  let before = 0
  let after = 0
  let added = 0
  let deleted = 0
  const lines = file.patch.split('\n')
  for (const [index, line] of lines.entries()) {
    if (line.startsWith('@@ ')) {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
      if (!hunk) return null
      before = Number(hunk[1])
      after = Number(hunk[2])
    } else if (line.startsWith('+')) {
      lines[index] = '+' + after++ + '|' + line.slice(1)
      added++
    } else if (line.startsWith('-')) {
      lines[index] = '-' + before++ + '|' + line.slice(1)
      deleted++
    } else if (line.startsWith(' ')) {
      before++
      after++
    } else if (line !== '\\ No newline at end of file' && line !== '') return null
  }
  return added === file.additions && deleted === file.deletions ? lines.join('\n') : null
}

export const reviewPlan = (target: ReviewTarget, input: unknown) => {
  const decoded = Schema.decodeUnknownResult(Comparison)(input)
  if (decoded._tag === 'Failure') return null
  const { base_commit, files } = decoded.success
  if (
    base_commit.sha !== target.baseSha ||
    files.length === 0 ||
    files.length !== target.changedFiles ||
    new Set(files.map((file) => file.filename)).size !== files.length
  )
    return null
  let risk: Risk = 'low'
  let added = 0
  let deleted = 0
  let totalBytes = 0
  let batchBytes = 0
  const noTextDiff: string[] = []
  const batches: ReviewFile[][] = []
  let batch: ReviewFile[] = []
  for (const file of files) {
    risk = higherRisk(risk, pathRisk(file.filename))
    if (file.previous_filename) risk = higherRisk(risk, pathRisk(file.previous_filename))
    if ((file.status === 'renamed' || file.status === 'copied') && !file.previous_filename) return null
    const patch = numberPatch(file)
    if (patch === null) return null
    if (patch === '') {
      noTextDiff.push(file.filename)
      continue
    }
    const numbered = { ...file, patch }
    const bytes = Buffer.byteLength(JSON.stringify(numbered)) + 2
    totalBytes += bytes
    if (bytes > maxBatchBytes || totalBytes > maxReviewBytes) return null
    if (batchBytes + bytes > maxBatchBytes) {
      batches.push(batch)
      batch = []
      batchBytes = 0
    }
    batch.push(numbered)
    batchBytes += bytes
    added += file.additions
    deleted += file.deletions
  }
  if (added !== target.additions || deleted !== target.deletions) return null
  return { risk, noTextDiff, batches: risk === 'low' || batch.length === 0 ? [] : [...batches, batch] }
}
