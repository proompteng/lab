import { readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import { Result } from 'effect'

import { canonicalJsonV1Result } from '../src/hash'
import { evaluateExitGeometryStudy, exitGeometryStudyInputVersion } from '../src/intraday-replay/exit-geometry-study'

const usage = `Usage: bun services/bayn/tools/bayn-exit-geometry-study.ts <episodes.json|episodes.jsonl> [--out <new-report.json>]

Use paths outside the checkout. Without --out the canonical report goes to stdout.
JSON accepts an episode array or an object with schemaVersion "${exitGeometryStudyInputVersion}" and episodes.
The object can override candidatePolicies ([{ id, policy }]) and slippageHundredthsBps ([0, 50, 100, 200] by default).
JSONL (.jsonl or .ndjson) accepts one episode per line and uses the registered policies and default slippage tiers.

Each episode binds an id, New York sessionDate, US equity symbol, side, setup, entryAt, flattenAt, entryPriceMicros,
initialStopMicros, targetPriceMicros, quantityAtoms (10^-9 shares), modeledRewardMicros, modeledRiskMicros,
regulatoryFeesMicros (observed cost, including explicit zero), and bars [{ startAt, openMicros, highMicros,
lowMicros, closeMicros }]. Use base-10 integer strings for quantities and money and canonical UTC timestamps
with milliseconds. Supply consecutive full minutes from the first bar starting at or after entryAt, ending no
later than flattenAt. receiptHash is the SHA-256 of the canonical report without receiptHash.`

const checkout = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)))

const outsideCheckout = (path: string) => {
  const rel = relative(checkout, path)
  if (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
    throw new Error('Episode input and report output must stay outside the checkout')
  }
  return path
}

const readBundle = (path: string): unknown => {
  if (!statSync(path).isFile()) throw new Error('Episode input must be a regular file')
  const content = readFileSync(path, 'utf8')
  if (/\.(jsonl|ndjson)$/i.test(path)) {
    const episodes = content.split(/\r?\n/).flatMap((line, index): unknown[] => {
      if (line.trim() === '') return []
      try {
        return [JSON.parse(line)]
      } catch {
        throw new Error(`Invalid episode JSON on line ${index + 1}`)
      }
    })
    return { schemaVersion: exitGeometryStudyInputVersion, episodes }
  }
  const data: unknown = JSON.parse(content)
  return Array.isArray(data) ? { schemaVersion: exitGeometryStudyInputVersion, episodes: data } : data
}

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({
      args: process.argv.slice(2),
      allowPositionals: true,
      options: { out: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    })
    if (values.help === true) process.stdout.write(`${usage}\n`)
    else {
      const [input] = positionals
      if (input === undefined || positionals.length !== 1) throw new Error(usage)
      const bundle = readBundle(outsideCheckout(realpathSync(input)))
      const json = `${Result.getOrThrow(canonicalJsonV1Result(evaluateExitGeometryStudy(bundle)))}\n`
      if (values.out === undefined) process.stdout.write(json)
      else {
        const requested = resolve(values.out)
        const output = outsideCheckout(resolve(realpathSync(dirname(requested)), basename(requested)))
        writeFileSync(output, json, { flag: 'wx', mode: 0o600 })
      }
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
