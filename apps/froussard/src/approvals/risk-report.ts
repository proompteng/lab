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

const alternatives = new Intl.ListFormat('en', { type: 'disjunction' })
const displayPath = (path: string) => path.replace(/[^a-zA-Z0-9_./-]/g, '_').slice(0, 256)
export const reviewMarker = (target: ReviewTarget) => `<!-- froussard:risk:v2 ${target.baseSha}...${target.headSha} -->`

export const reviewBody = (target: ReviewTarget, report: RiskReport) => {
  const marker = reviewMarker(target)
  if (report.status === 'unavailable') {
    const reason =
      report.reason === 'comparison' ? "I couldn't read the full diff." : "Flamingo couldn't finish the review."
    return `${marker}\n**Review incomplete.** ${reason}`
  }

  const { risk, reviewers, noTextDiff, findings } = report
  const label = `**${risk.charAt(0).toUpperCase()}${risk.slice(1)} risk.**`
  const files = `${target.changedFiles} ${target.changedFiles === 1 ? 'file' : 'files'}`
  const scope = noTextDiff.length ? `${target.changedFiles - noTextDiff.length} of ${files}` : files
  const issues = new Set(findings.map((f) => `- \`${displayPath(f.path)}:${f.line}\` ${concerns[f.kind]}`))
  const lines = [marker]
  if (!reviewers.length) {
    lines.push(`${label} I checked file paths only.`)
  } else if (issues.size) {
    lines.push(`${label} I found ${issues.size} ${issues.size === 1 ? 'issue' : 'issues'} in ${scope}.`, '', ...issues)
  } else {
    const checks = alternatives.format(reviewers.map((role) => (role === 'adversarial' ? 'security' : role)))
    lines.push(`${label} I found no ${checks} issues in ${scope}.`)
  }
  if (noTextDiff.length) {
    const names = noTextDiff
      .slice(0, 2)
      .map((path) => `\`${displayPath(path.slice(path.lastIndexOf('/') + 1))}\``)
      .join(', ')
    const rest = noTextDiff.length > 2 ? ` and ${noTextDiff.length - 2} more` : ''
    lines.push('', `GitHub provided no text diff for ${names}${rest}.`)
  }
  return lines.join('\n')
}
