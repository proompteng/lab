import { gzipSync } from 'node:zlib'
import { sha256 } from '../hash'

export const equityExecutionTapeFixture = (
  range: { readonly startAt: string; readonly endAt: string },
  events: readonly unknown[],
) => {
  const header = { schemaVersion: 'bayn.historical-sip-execution-tape.v2', ...range }
  const text = [header, ...events].map((row) => JSON.stringify(row)).join('\n') + '\n'
  const bytes = gzipSync(text)
  return { bytes, reference: { ...range, sha256: sha256(bytes) } }
}
