import { parseRunnerTelemetry, runnerDiffSchema, type RunnerTelemetry } from '../runner-telemetry'
import { redactInspectionText } from '../runner-redact'
import { asRecord, asString, readNested } from '../server/primitives'
import type { loadSteeringRun } from './store'

const LOG_BYTES = 256 * 1024
const LOG_LINES = 200
const STALL_MS = 5 * 60 * 1000
const TOOL_KINDS = new Set<RunnerTelemetry['activeTools'][number]['kind']>([
  'commandExecution',
  'mcpToolCall',
  'fileChange',
  'webSearch',
  'dynamicToolCall',
])

type Run = Awaited<ReturnType<typeof loadSteeringRun>>
type ReadTelemetry = {
  list: (namespace: string, selector: string) => Promise<unknown>
  logs: (namespace: string, pod: string, tailLines: number, limitBytes: number) => Promise<string>
}

const isoOrNow = (value: unknown, fallback: string) => {
  const text = asString(value)
  return text && Number.isFinite(Date.parse(text)) ? text : fallback
}

const createFallbackSnapshot = (at: string): RunnerTelemetry => ({
  version: 1,
  state: 'running',
  startedAt: at,
  heartbeatAt: at,
  lastActivityAt: at,
  podName: null,
  model: null,
  effort: null,
  threadId: null,
  turnId: null,
  activeTools: [],
  activeToolCount: 0,
  usage: null,
  quota: null,
  publishErrors: 0,
  paused: false,
  recentEvents: [],
  errors: 0,
  diff: null,
})

const readHeartbeat = (logs: string, fallbackAt: string) => {
  let snapshot: RunnerTelemetry | null = null
  for (const rawLine of logs.slice(-LOG_BYTES).split('\n')) {
    const line = rawLine.trim()
    if (!line.startsWith('{')) continue
    let parsed: Record<string, unknown> | null = null
    try {
      parsed = asRecord(JSON.parse(line))
    } catch {
      // A bounded pod log can begin partway through a JSON line or include plain-text runner logs.
      continue
    }
    const event = asRecord(parsed?.event)
    if (!event) continue
    const at = isoOrNow(parsed?.ts, fallbackAt)

    if (event.type === 'heartbeat') {
      const beat = parseRunnerTelemetry(event.telemetry)
      if (beat) {
        snapshot = {
          ...beat,
          activeTools: [...beat.activeTools],
          ...(beat.recentEvents ? { recentEvents: [...beat.recentEvents] } : {}),
        }
      }
      continue
    }

    if (event.type === 'workspace_diff') {
      const diff = runnerDiffSchema.safeParse(event.diff)
      if (diff.success) {
        snapshot ??= createFallbackSnapshot(at)
        snapshot.diff = diff.data
        snapshot.lastActivityAt = at
      }
      continue
    }

    if (event.type === 'tool') {
      const id = asString(event.id)?.slice(0, 256)
      const status = asString(event.status)
      if (!id || (status !== 'started' && status !== 'completed')) continue
      snapshot ??= createFallbackSnapshot(at)
      const rawKind = asString(event.kind) as RunnerTelemetry['activeTools'][number]['kind'] | null
      const kind = rawKind && TOOL_KINDS.has(rawKind) ? rawKind : 'dynamicToolCall'
      const title = (asString(event.title) ?? kind).slice(0, 256)
      const failed = event.failed === true
      const activeTools = snapshot.activeTools.filter((tool) => tool.id !== id)
      if (status === 'started') {
        activeTools.push({ id, kind, title, startedAt: isoOrNow(event.startedAt, at) })
      } else if (failed) {
        snapshot.errors = (snapshot.errors ?? 0) + 1
      }
      snapshot.activeTools = activeTools.slice(-8)
      snapshot.activeToolCount = snapshot.activeTools.length
      const recent = [...(snapshot.recentEvents ?? [])]
      const label = kind === 'commandExecution' ? kind : title
      recent.push({
        at,
        type: 'tool',
        text: `${status === 'started' ? 'Started' : failed ? 'Failed' : 'Completed'} ${label}`.slice(0, 400),
      })
      snapshot.recentEvents = recent.slice(-5)
      snapshot.lastActivityAt = at
      continue
    }

    if (event.type === 'steering' || event.type === 'steering_directive') {
      if (typeof event.paused === 'boolean') {
        snapshot ??= createFallbackSnapshot(at)
        snapshot.paused = event.paused
        snapshot.lastActivityAt = at
      } else if (snapshot) {
        snapshot.lastActivityAt = at
      }
    }
  }
  return snapshot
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
        snapshot = readHeartbeat(await read.logs(namespace, pod, LOG_LINES, LOG_BYTES), new Date(now).toISOString())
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
    lastActivityAt: snapshot?.lastActivityAt ?? null,
    threadId: snapshot?.threadId ? safe(snapshot.threadId) : null,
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
    trajectory: snapshot?.trajectory ?? null,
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
