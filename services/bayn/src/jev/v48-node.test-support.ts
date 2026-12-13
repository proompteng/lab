import { readFileSync } from 'node:fs'
import { Result } from 'effect'

import { replayV48ShadowDecision } from '../intraday-replay/v48'
import { v48Hash } from './v48-source'
import { shadowHistory } from './v48.test-support'

const records = JSON.parse(readFileSync(0, 'utf8'))
const history = shadowHistory()
for (const record of records) {
  const replayed = Result.getOrThrow(replayV48ShadowDecision({ ...record, history }))
  process.stdout.write(v48Hash(replayed) + '\n')
}
