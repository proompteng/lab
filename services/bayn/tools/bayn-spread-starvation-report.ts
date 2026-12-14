import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'

import { Schema } from 'effect'

import { summarizeSpreadStarvation, type EntrySpreadGatePolicy } from '../src/jev/spread-gate'
import { marketQuoteMaximumAgeMs } from '../src/market-data/history'
import { EquityCutFeed } from '../src/market-data/sip/provenance'

const usage = `Usage: bun services/bayn/tools/bayn-spread-starvation-report.ts <observations.jsonl> [policies.json]

Keep exports outside the checkout. Each line is a JSON object with:
  observedAt: UTC cycle/cut timestamp
  quote: one raw IEX archive quote or normalized SIP raw quote (including feed and source provenance)
  regularSession: { regularOpenAt, regularCloseAt } from the provider calendar (required for SIP)
  targetDistanceMicros: optional positive integer string in price micros per share

Supply one row per candidate symbol, cut and feed. Only rows from a policy's own feed enter its
denominator. Use matched export windows and symbols for comparisons; the report does not join cuts.
Counts give exact rates. Rates, shares and spreads are shown in millionths of a basis point.
HHI is shown in millionths of a point on the 0 to 10,000 point scale.
Optional policies.json is an array of { id, policy } objects using bayn.jev-spread-gate-policy.v1.
Defaults: iex_5bps, sip_5bps, iex_15bps; 1 unit of displayed size per side, 10 s freshness,
10% half-spread/target cap (when supplied), and a 35% concentration flag. Diagnostic only.
Writes one bayn.spread-starvation-report.v1 JSON receipt to stdout.`

const policy = (feed: EquityCutFeed, maximumSpreadBps: number): EntrySpreadGatePolicy => ({
  schemaVersion: 'bayn.jev-spread-gate-policy.v1',
  feed,
  maximumSpreadBps,
  minimumDisplayedSize: 1,
  maximumQuoteAgeMs: marketQuoteMaximumAgeMs,
  maximumHalfSpreadToTargetRatioBps: 1_000,
  maximumSymbolEntryShareBps: 3_500,
})

const defaultPolicies = [
  { id: 'iex_5bps', policy: policy(EquityCutFeed.Iex, 5) },
  { id: 'sip_5bps', policy: policy(EquityCutFeed.Sip, 5) },
  { id: 'iex_15bps', policy: policy(EquityCutFeed.Iex, 15) },
]
const parseJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))

const main = async ([path, policiesPath, ...extra]: readonly string[]) => {
  if (path === '--help' && policiesPath === undefined) {
    process.stdout.write(`${usage}\n`)
    return
  }
  if (path === undefined || path.startsWith('-') || extra.length > 0) throw new Error(usage)

  const policies = policiesPath === undefined ? defaultPolicies : parseJson(await readFile(policiesPath, 'utf8'))
  const observations: unknown[] = []
  const lines = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity })
  for await (const line of lines) {
    try {
      observations.push(parseJson(line))
    } catch (cause) {
      throw new Error(`invalid JSON at observation line ${observations.length + 1}`, { cause })
    }
  }
  const report = summarizeSpreadStarvation(observations, policies)
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2))
  } catch (cause) {
    process.stderr.write(`bayn-spread-starvation-report: ${cause instanceof Error ? cause.message : String(cause)}\n`)
    process.exitCode = 1
  }
}
