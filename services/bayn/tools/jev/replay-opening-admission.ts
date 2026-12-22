import { readFileSync } from 'node:fs'
import { sha256 } from '../../src/hash'
import { calibrateOpeningRoles, evaluateOpeningAdmission } from '../../src/jev/opening-admission'
import { openingBasketMark, openingBasketStress } from './opening-outcomes'
import { readOpeningArchive } from './replay-opening-conviction'

export function replayOpeningAdmission(archive: Buffer, digest: string, controlDigest: string) {
  const { baseline, receipts, sample } = readOpeningArchive(archive, digest)
  if (sha256(JSON.stringify(baseline) + '\n') !== controlDigest) throw new Error('Opening control replay changed')
  const rows = sample.flatMap(({ session, pairs, isDiagnostic }) => {
    const { sessionDate } = session
    const bars = session.bars.filter((b) => b.final)
    return (['control', 'candidate'] as const).map((arm) => {
      const legs = pairs.map((p) => ({ order: p.order, request: p[arm].request }))
      const opening = evaluateOpeningAdmission(legs, receipts)
      if (opening.decisions.some((d) => d.reason !== 'MISSING_RECEIPT'))
        throw new Error('Unexpected opening request coverage')
      const variants = (['roles', 'rolesWithCatalyst', 'rolesWithAllTails'] as const).map((variant) => {
        const evaluation = calibrateOpeningRoles(legs, receipts, variant)
        if (evaluation.status !== 'OBSERVED') throw new Error('Invalid baseline receipt')
        const orders = legs
          .filter((l) => evaluation.symbols.includes(l.order.symbol))
          .map(({ order }) =>
            order.tag === 'F1_MEGA_HEDGE' ? { ...order, notionalUsd: evaluation.exposure!.hedgeUsd } : order,
          )
        const outcome = openingBasketMark(orders, bars, sessionDate)
        const stress = openingBasketStress(orders, bars, sessionDate)
        return { ...evaluation, outcome, stress }
      })
      return { sessionDate, isDiagnostic, arm, opening, variants }
    })
  })
  const summary = (['control', 'candidate'] as const).flatMap((arm) => {
    const paired = rows.filter((row) => row.arm === arm && !row.isDiagnostic)
    return paired[0]!.variants.map(({ variant }, index) => {
      const baskets = paired.map((row) => row.variants[index]!).filter((v) => v.symbols.length > 0)
      const unpriced = baskets.filter((v) => v.outcome.netUsd === null || v.stress === null).length
      const complete = baskets.length > 0 && unpriced === 0
      const marks = baskets.map((v) => v.outcome.netUsd!)
      const netUsd = complete ? marks.reduce((a, b) => a + b, 0) : null
      return {
        arm,
        variant,
        sessions: paired.length,
        baskets: baskets.length,
        unpriced,
        netUsd,
        sixBpsNetUsd: complete ? baskets.reduce((a, v) => a + v.stress!.sixBpsNetUsd, 0) : null,
        excludingBestNetUsd: netUsd !== null && marks.length > 1 ? netUsd - Math.max(...marks) : null,
      }
    })
  })
  return {
    digest,
    controlDigest,
    model: baseline.model,
    exclusions: baseline.exclusions,
    evidence: 'INSPECTED_ARCHIVE',
    comparison: baseline.comparison,
    limitations: ['UNMEASURED_OPENING_QUESTION', 'NO_UNSEEN_HOLDOUT', 'NO_P2', 'PLANNED_NET_EXPOSURE_ONLY'],
    controls: { control: baseline.control.variants[0], candidate: baseline.candidate.variants[0] },
    summary,
    rows,
  }
}

if (import.meta.main) {
  const path = process.argv[2]
  if (path === undefined) throw new Error('Pass the frozen archive listed in tools/jev/opening-chart-study.sha256')
  const digest = (name: string) => readFileSync('tools/jev/' + name + '.sha256', 'utf8').split(' ')[0]!
  console.log(
    JSON.stringify(
      replayOpeningAdmission(readFileSync(path), digest('opening-chart-study'), digest('opening-conviction')),
    ),
  )
}
