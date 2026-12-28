import { parentPort } from 'node:worker_threads'

import {
  projectAuditDecisionRow,
  type DecisionWorkerJob,
  type DecisionWorkerReply,
} from './live-profitability-audit-postgres'

if (parentPort !== null) {
  const port = parentPort
  port.on('message', (job: DecisionWorkerJob) => {
    try {
      const value = projectAuditDecisionRow(job.row, job.account, job.date)
      const reply: DecisionWorkerReply = { id: job.id, ok: true, value }
      port.postMessage(reply)
    } catch (cause) {
      const reply: DecisionWorkerReply = {
        id: job.id,
        ok: false,
        message: `Audit decision verification worker failed for ${job.date}: ${cause instanceof Error ? cause.message : String(cause)}`,
      }
      port.postMessage(reply)
    }
  })
}
