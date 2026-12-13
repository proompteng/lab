import type { RiskFinding } from './flamingo'
import type { Reviewer, ReviewTarget, Risk } from './risk-policy'

export type RiskReport =
  | {
      status: 'reviewed'
      risk: Risk
      reviewers: readonly Reviewer[]
      noTextDiff: readonly string[]
      findings: readonly RiskFinding[]
    }
  | { status: 'unavailable'; reason: 'comparison' | 'inference' }

const concerns: Record<RiskFinding['kind'], string> = {
  'incorrect-result': 'Check the result for this input.',
  'duplicate-effect': 'A retry may run this twice.',
  'lost-update': 'A concurrent write may overwrite this change.',
  'data-loss': 'This may discard data.',
  'failed-recovery': 'A failure may leave this operation stuck.',
  'access-control': "Check the caller's permissions.",
  'unsafe-execution': 'Untrusted input may change what runs.',
  'exposed-secret': 'This may expose a secret.',
}

const displayPath = (path: string) => path.replace(/[^a-zA-Z0-9_./-]/g, '_').slice(0, 256)
const fileCount = (count: number) => `${count} ${count === 1 ? 'file' : 'files'}`
const missingDiffNote = (paths: readonly string[]) => {
  const names = paths.slice(0, 2).map((path) => `\`${displayPath(path.slice(path.lastIndexOf('/') + 1))}\``)
  if (paths.length === 1) return `No text diff for ${names[0]}.`
  if (paths.length === 2) return `No text diff for ${names[0]} and ${names[1]}.`
  return `No text diff for ${names[0]}, ${names[1]}, and ${paths.length - 2} more.`
}

export const reviewMarker = '<!-- froussard:risk:v3 -->'
export const reviewRevision = (target: ReviewTarget) =>
  `<!-- froussard:risk:revision ${target.baseSha}...${target.headSha} -->`

export const reviewBody = (target: ReviewTarget, report: RiskReport) => {
  const header = [reviewMarker, reviewRevision(target)]
  if (report.status === 'unavailable') {
    const reason = report.reason === 'comparison' ? 'full diff unavailable.' : 'Flamingo did not complete the review.'
    return [...header, `Review incomplete: ${reason}`].join('\n')
  }

  const { reviewers, noTextDiff, findings } = report
  const files = fileCount(target.changedFiles)
  const reviewedFiles = target.changedFiles - noTextDiff.length
  const scope = noTextDiff.length ? `${reviewedFiles} of ${files}` : files
  const issues = new Set(findings.map((f) => `- \`${displayPath(f.path)}:${f.line}\` ${concerns[f.kind]}`))
  const lines = [...header]
  if (!reviewers.length || reviewedFiles <= 0) {
    lines.push(`File paths checked only (${files}); diff not reviewed.`)
  } else if (issues.size) {
    lines.push(`${issues.size} ${issues.size === 1 ? 'issue' : 'issues'} found in ${scope}.`, '', ...issues)
  } else {
    lines.push(`No issues found in ${scope}.`)
  }
  if (noTextDiff.length) lines.push('', missingDiffNote(noTextDiff))
  return lines.join('\n')
}
