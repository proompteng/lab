import { quantityScale } from '@/src/quantity'
import type { AuditEntry, AuditFill, AuditJevEvaluation, XenonEntryTag, XenonPolicy } from './evidence'

export const notionalPerMicro = 1_000n * quantityScale
export const usdMicros = (notional: bigint) => notional / notionalPerMicro
export const fillNotional = (fill: AuditFill) => BigInt(fill.priceAtoms) * BigInt(fill.quantityAtoms)
export const tradedNotionalMicros = (fills: readonly AuditFill[]) =>
  usdMicros(fills.reduce((sum, fill) => sum + fillNotional(fill), 0n))

// Realized amounts are the booked fill movements, not differences of independently rounded order notionals.
export const fillEconomics = (fills: readonly AuditFill[], missingFillEvents: number) => {
  const gross = fills.reduce<bigint | null>(
    (sum, fill) => (sum === null || fill.realizedMicros === null ? null : sum + BigInt(fill.realizedMicros)),
    missingFillEvents === 0 ? 0n : null,
  )
  const direct = fills.reduce((sum, fill) => sum + BigInt(fill.feeMicros), 0n)
  return {
    fills: fills.length,
    grossRealizedMicros: gross?.toString() ?? null,
    directFeesMicros: direct.toString(),
    afterDirectFeesMicros: gross === null ? null : (gross - direct).toString(),
    tradedNotionalMicros: tradedNotionalMicros(fills).toString(),
  }
}

export type FilledEntryKind = 'FIRST_ENTRY' | 'SAME_SIDE_REENTRY' | 'OPPOSITE_SIDE_REENTRY'
type Entry = Pick<AuditEntry, 'id' | 'xenonPolicy' | 'xenonTag' | 'originatingMinute' | 'quantityAtoms'> & {
  readonly filledQuantityAtoms: string
}

export const basketFamily = {
  F1_DIR_ETF: 'F1',
  F1_DIR_SEMI: 'F1',
  F1_MEGA_HEDGE: 'F1',
  F3_W1A_L: 'F3_W1A',
  F3_W1A_S: 'F3_W1A',
  F3_W1B_ETF: 'F3_W1B',
  P2_MID_ETF: 'P2_MID',
  P2_MID_MEGA: 'P2_MID',
  P2_MID_SEMI: 'P2_MID',
} as const satisfies Record<XenonEntryTag, string>

export const policyKey = (policy: XenonPolicy | null | undefined) =>
  policy == null
    ? 'UNATTRIBUTED'
    : [policy.strategyProtocol, policy.admissionMode, policy.riskMultiplier, policy.observedRanking].join('|')

export const xenonTrading = (
  entries: readonly Entry[],
  fills: readonly AuditFill[],
  ownerByFill: ReadonlyMap<string, AuditEntry>,
  kindByEntry: ReadonlyMap<string, FilledEntryKind>,
  evaluations: readonly AuditJevEvaluation[],
  missingFillEvents: number,
) => {
  const executions = Map.groupBy(fills, (fill) => ownerByFill.get(fill.id)?.id)
  const leg = (entry?: Entry) =>
    ({
      entry,
      fills: executions.get(entry?.id) ?? [],
      family: entry?.xenonTag === undefined ? 'UNATTRIBUTED' : basketFamily[entry.xenonTag],
      originatingMinute: entry?.originatingMinute ?? null,
      entryKind: entry?.filledQuantityAtoms === '0' ? 'NO_FILL' : (kindByEntry.get(entry?.id ?? '') ?? 'UNATTRIBUTED'),
      policy: entry?.xenonPolicy,
    }) as const
  const legs = entries.map(leg)
  if (executions.has(undefined)) legs.push(leg())
  const contribution = (rows: readonly ReturnType<typeof leg>[]) => {
    const attempts = rows.flatMap(({ entry }) => entry ?? [])
    const filled = attempts.filter((entry) => BigInt(entry.filledQuantityAtoms) > 0n)
    return {
      entries: attempts.length,
      filledEntries: filled.length,
      partiallyFilledEntries: filled.filter((entry) => BigInt(entry.filledQuantityAtoms) < BigInt(entry.quantityAtoms))
        .length,
      ...fillEconomics(
        rows.flatMap((row) => row.fills),
        missingFillEvents,
      ),
    }
  }

  // A grace-minute retry belongs to its originating basket, not a new window. An entry after flat is a new leg.
  const baskets = Map.groupBy(legs, (row) =>
    [row.originatingMinute, row.family, row.entryKind, policyKey(row.policy)].join('|'),
  )
  const byBasket = [...baskets.values()]
    .map((rows) => {
      const { family, originatingMinute, entryKind, policy } = rows[0]!
      return {
        family,
        originatingMinute,
        entryKind,
        policy: policy ?? null,
        tags: [...new Set(rows.flatMap(({ entry }) => entry?.xenonTag ?? []))].sort(),
        ...contribution(rows),
      }
    })
    .sort((a, b) => (a.originatingMinute ?? Number.MAX_SAFE_INTEGER) - (b.originatingMinute ?? Number.MAX_SAFE_INTEGER))

  const policies = Map.groupBy(legs, (row) => policyKey(row.policy))
  const decisions = Map.groupBy(evaluations, (row) => policyKey(row.xenonPolicy))
  const byPolicy = [...new Set([...policies.keys(), ...decisions.keys()])].sort().map((key) => {
    const rows = policies.get(key) ?? []
    const matched = decisions.get(key) ?? []
    const activeAdmitted = matched.filter((row) => row.activeAdmitted).length
    return {
      policy: rows[0]?.policy ?? matched[0]?.xenonPolicy ?? null,
      evaluations: matched.length,
      activeAdmitted,
      activeRejected: matched.length - activeAdmitted,
      ...contribution(rows),
    }
  })
  return { byBasket, byPolicy }
}
