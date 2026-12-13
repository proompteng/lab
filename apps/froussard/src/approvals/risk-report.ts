import { flamingoModel, type RiskFinding } from './flamingo'
import type { Reviewer, ReviewTarget, Risk } from './risk-policy'

export type RiskReport =
  | {
      status: 'reviewed'
      risk: Risk
      pathRisk: Risk
      examples: readonly string[]
      reviewers: readonly Reviewer[]
      noTextDiff: readonly string[]
      findings: readonly RiskFinding[]
    }
  | { status: 'unavailable'; reason: 'comparison' | 'inference' }

const checks: Record<Reviewer, string> = {
  correctness: 'Correctness · changed behavior, validation and edge cases',
  reliability: 'Reliability · retries, concurrency and recovery',
  adversarial: 'Adversarial · permissions, financial limits and trust boundaries',
}
const concerns: Record<RiskFinding['kind'], string> = {
  'incorrect-result': 'Check the result against the expected behavior for this input.',
  'duplicate-effect': 'A retry may apply the same operation twice.',
  'lost-update': 'A concurrent write may overwrite a newer change.',
  'data-loss': 'This change may discard data that should survive.',
  'failed-recovery': 'A failure may leave the operation unable to resume.',
  'access-control': 'Check whether the caller has permission for this action.',
  'unsafe-execution': 'Check whether untrusted input can change the executed operation.',
  'exposed-secret': 'Sensitive data may be exposed here.',
}

const displayPath = (path: string) => path.replace(/[^a-zA-Z0-9_./-]/g, '_').slice(0, 256)

export const reviewMarker = (target: ReviewTarget) => `<!-- froussard:risk:v2 ${target.baseSha}...${target.headSha} -->`

export const reviewBody = (target: ReviewTarget, report: RiskReport) => {
  const lines = [
    reviewMarker(target),
    '### Tuslagch risk review',
    '',
    `Commit \`${target.headSha.slice(0, 12)}\` · ${target.changedFiles} ${target.changedFiles === 1 ? 'file' : 'files'} · +${target.additions} / −${target.deletions}`,
    '',
  ]
  if (report.status === 'unavailable') {
    lines.push(
      report.reason === 'comparison'
        ? '**Review incomplete.** A complete GitHub comparison was unavailable or exceeded the review size limit.'
        : '**Review incomplete.** Flamingo did not return a complete, valid assessment.',
    )
  } else {
    const { reviewers, noTextDiff } = report
    lines.push(`**Risk level** · ${report.risk}`, '')
    if (noTextDiff.length) {
      const names = noTextDiff
        .slice(0, 5)
        .map((path) => '`' + displayPath(path) + '`')
        .join(', ')
      const rest = noTextDiff.length > 5 ? ` and ${noTextDiff.length - 5} more` : ''
      if (reviewers.length)
        lines.push(`**Reviewed ${target.changedFiles - noTextDiff.length} of ${target.changedFiles} files.**`)
      lines.push(`GitHub supplied no text diff for ${names}${rest}.`, '')
    }
    if (!reviewers.length) {
      lines.push(
        report.risk === 'low'
          ? 'The changed paths qualify for the low-risk policy. No model review ran.'
          : 'Only path risk was assessed. No model review ran.',
      )
    } else {
      if (report.examples.length)
        lines.push(
          `Paths rated ${report.pathRisk} include ${report.examples.map((path) => '`' + displayPath(path) + '`').join(', ')}.`,
          '',
        )
      if (report.risk !== report.pathRisk)
        lines.push(`Flamingo raised the review level from ${report.pathRisk} to ${report.risk}.`, '')
      lines.push(...reviewers.map((reviewer) => `- ${checks[reviewer]}`), '')
      if (!report.findings.length)
        lines.push(
          noTextDiff.length ? '**No confirmed findings in the reviewed files.**' : '**No confirmed findings.**',
        )
      else {
        lines.push('**Findings**', '')
        const items = report.findings.map((f) => {
          const path = displayPath(f.path)
          return `- \`${path}:${f.line}\` · ${f.reviewer} · ${concerns[f.kind]}`
        })
        lines.push(...new Set(items))
      }
      lines.push('', `Reviewed with internal Flamingo (\`${flamingoModel}\`).`)
    }
  }
  lines.push('', '_Advisory only. Tuslagch evaluates approval separately._')
  return lines.join('\n')
}
