import { Result, Schema } from 'effect'

import { prepareBacktest } from '@/src/intraday-replay/backtest'
import { validateBacktestSourceReceipt } from '@/src/intraday-replay/source'
import { JevOperatingAllocationsSchema } from '@/src/jev/experiment-economics'
import { Sha256Schema, strictParseOptions } from '@/src/schemas'

const blocks = Schema.Array(
  Schema.Struct({
    input: Schema.Unknown,
    receipt: Schema.String,
    digest: Sha256Schema,
    operatingAllocations: JevOperatingAllocationsSchema,
  }),
).check(Schema.isMinLength(2))

// Native input and receipt validation is pure. Never start a worker or open an accounting connection here.
export function preflight(data: unknown) {
  for (const block of Result.getOrThrow(Schema.decodeUnknownResult(blocks, strictParseOptions)(data))) {
    const source = Result.getOrThrow(validateBacktestSourceReceipt(block.receipt, block.digest))
    const { input, brokerSessions } = Result.getOrThrow(prepareBacktest(block.input, source))
    const [session] = brokerSessions
    if (
      brokerSessions.length !== 1 ||
      session === undefined ||
      session.openAt !== input.interval.startAt ||
      session.closeAt !== input.interval.endAt ||
      block.operatingAllocations.length !== 1 ||
      block.operatingAllocations[0]?.sessionDate !== session.date
    )
      throw new Error('Require one complete broker session with matching cost allocations')
    if (input.entrySizingControl !== undefined || input.freshAnchorControl !== undefined)
      throw new Error('Instruction-variant economics cannot change entry controls')
  }
}

if (import.meta.main) preflight(JSON.parse(await Bun.stdin.text()))
