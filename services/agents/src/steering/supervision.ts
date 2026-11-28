import { parseRunnerTelemetry, type RunnerTelemetry } from '../runner-telemetry'
import { redactInspectionText } from '../runner-redact'
import { asRecord, asString, readNested } from '../server/primitives'
import type { loadSteeringRun } from './store'

const LOG_BYTES = 256 * 1024
const LOG_LINES = 200
const STALL_MS = 5 * 60 * 1000

type Run = Awaited<ReturnType<typeof loadSteeringRun>>
type ReadTelemetry = {
  list: (namespace: string, selector: string) => Promise<unknown>
  logs: (namespace: string, pod: string, tailLines: number, limitBytes: number) => Promise<string>
}

const readHeartbeat = (logs: string) => {
  for (const line of logs.slice(-LOG_BYTES).split('\n').reverse()) {
    if (!line.startsWith('{')) continue
    try {
      const event = asRecord(JSON.parse(line).event)
      if (event?.type !== 'heartbeat') continue
      const snapshot = parseRunnerTelemetry(event.telemetry)
      if (snapshot) return snapshot
    } catch {
      // A bounded pod log can begin partway through a JSON line.
    }
  }
  return null
}

const elapsed = (start: unknown, end: number) => {
  const stamp = Date.parse(asString(start) ?? '')
  return Number.isFinite(stamp) && Number.isFinite(end) ? Math.max(0, end - stamp) : null
}

export const inspectRun = async (run: Run, read: ReadTelemetry, now = Date.now()) => {
  const { name, namespace, uid } = run.identity
  const phase = run.status?.phase ?? 'Pending'
  const runFinishedAt = asString(readNested(run.raw, ['status', 'finishedAt']))
  const terminal = Boolean(runFinishedAt) || ['Succeeded', 'Failed', 'Cancelled', 'Canceled', 'Skipped'].includes(phase)
  const runner = asRecord(readNested(run.raw, ['status', 'runner']))
  const finishedAt = terminal ? (runFinishedAt ?? asString(runner?.finishedAt)) : null
  const persisted = parseRunnerTelemetry(runner?.telemetry)
  let snapshot: RunnerTelemetry | null = terminal ? persisted : null
  let source: 'status' | 'pod' | 'unavailable' = snapshot ? 'status' : 'unavailable'
  let telemetryError: string | null = null
  if (!snapshot) {
    try {
      const ref = run.status?.runtimeRef
      const selector = `agents.proompteng.ai/run-uid=${uid}`
      const list = await read.list(namespace, selector)
      const pods = Array.isArray(list) ? list.map(asRecord).filter((pod) => pod !== null) : []
      const candidate = pods
        .filter((pod) => {
          const owners = readNested(pod, ['metadata', 'ownerReferences'])
          // Prefer the exact current Job, not a previous workflow step or a replaced Job.
          return (
            !ref?.uid ||
            (Array.isArray(owners) && owners.some((owner) => owner?.kind === 'Job' && owner.uid === ref.uid))
          )
        })
        .sort((left, right) => {
          const running = (pod: unknown) => Number(readNested(pod, ['status', 'phase']) === 'Running')
          const created = (pod: unknown) => asString(readNested(pod, ['metadata', 'creationTimestamp'])) ?? ''
          return running(right) - running(left) || created(right).localeCompare(created(left))
        })
        .at(0)
      const pod = asString(readNested(candidate, ['metadata', 'name']))
      if (pod) {
        snapshot = readHeartbeat(await read.logs(namespace, pod, LOG_LINES, LOG_BYTES))
        if (snapshot) source = 'pod'
      }
    } catch {
      telemetryError = 'Runner Pod telemetry could not be read'
    }
  }

  const safe = (value: string) => redactInspectionText(value)
  return {
    name,
    namespace,
    uid,
    phase,
    elapsedMs: elapsed(
      readNested(run.raw, ['status', 'startedAt']) ??
        snapshot?.startedAt ??
        readNested(run.raw, ['metadata', 'creationTimestamp']),
      terminal ? Date.parse(finishedAt ?? snapshot?.heartbeatAt ?? '') : now,
    ),
    telemetrySource: source,
    telemetryError,
    heartbeatAt: snapshot?.heartbeatAt ?? null,
    paused: terminal ? false : (snapshot?.paused ?? null),
    model: asString(snapshot?.model ?? runner?.model) ? safe(String(snapshot?.model ?? runner?.model)) : null,
    effort: asString(snapshot?.effort ?? runner?.effort) ? safe(String(snapshot?.effort ?? runner?.effort)) : null,
    activeTools: terminal
      ? []
      : (snapshot?.activeTools ?? []).map(({ kind, title, startedAt }) => {
          const ageMs = elapsed(startedAt, now)
          return {
            kind,
            title: kind === 'commandExecution' ? kind : safe(title),
            startedAt,
            ageMs,
            stalled: ageMs !== null && ageMs > STALL_MS,
          }
        }),
    usage: snapshot?.usage ?? null,
    quota: snapshot?.quota
      ? {
          ...snapshot.quota,
          limitId: snapshot.quota.limitId ? safe(snapshot.quota.limitId) : null,
          limitName: snapshot.quota.limitName ? safe(snapshot.quota.limitName) : null,
        }
      : null,
    recentEvents: snapshot?.recentEvents?.map((event) => ({ ...event, text: safe(event.text) })) ?? [],
    mcpTools: snapshot?.mcpTools?.map((entry) => ({ ...entry, server: safe(entry.server) })) ?? null,
    errors: snapshot?.errors ?? null,
    lastError: snapshot?.lastError ? safe(snapshot.lastError) : null,
    diff: snapshot?.diff
      ? {
          ...snapshot.diff,
          files: snapshot.diff.files.map((file) => ({ path: safe(file.path), change: safe(file.change) })),
        }
      : null,
  }
}
