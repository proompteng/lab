import { readFileSync } from 'node:fs'
import { Result } from 'effect'

import { replayV48ShadowDecision } from '../intraday-replay/v48'
import { readV48ShadowDay, v48Hash } from './v48-source'
import { shadowHistory } from './v48.test-support'

const records = JSON.parse(readFileSync(0, 'utf8'))
const defaultHistory = shadowHistory()
for (const record of records) {
  const history =
    record.historyRecords === undefined
      ? defaultHistory
      : record.historyRecords.map((item: { readonly document: unknown; readonly hash: string }) =>
          readV48ShadowDay(item.document, item.hash),
        )
  const replayed = Result.getOrThrow(replayV48ShadowDecision({ ...record, history }))
  process.stdout.write(v48Hash(replayed) + '\n')
}
