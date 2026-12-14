import type { TengriAgent } from '@/lib/tengri/types'

const PLACEHOLDER = '—'

export type DesktopLifecycleAction = 'delete-agent' | 'sleep-agent'

export async function commitDesktopLifecycleAction({
  action,
  onCommitted,
  request,
}: {
  action: DesktopLifecycleAction
  onCommitted: (action: DesktopLifecycleAction) => void
  request: () => Promise<unknown>
}): Promise<void> {
  await request()
  onCommitted(action)
}

export function shouldRefreshCodexAccount({
  active,
  documentVisible,
}: {
  active: boolean
  documentVisible: boolean
}): boolean {
  return active && documentVisible
}

export function selectSleepRequestError(localError: string, connectionWarning: string): string {
  return localError || connectionWarning
}

export function idleInterval(minutes: number) {
  if (minutes === 0) return 'Never'
  if (minutes === 1) return '1 minute'
  if (minutes === 60) return '1 hour'
  return minutes % 60 === 0 ? `${minutes / 60} hours` : `${minutes} minutes`
}

export function sleepDetail(agent: TengriAgent) {
  const idle = agent.conditions.some(
    (condition) =>
      condition.type === 'AutomaticSleep' && condition.status === 'True' && condition.reason === 'IdleTimeout',
  )
  const interval = agent.power.idleTimeoutMinutes
  const reason = idle ? 'Tengri went to sleep after inactivity. ' : ''
  const setting = interval
    ? `Automatic sleep is set to ${idleInterval(interval)} in Settings → Power & Sleep.`
    : 'Automatic sleep is off.'
  return `${reason}Your files and chats are saved. ${setting}`
}

export function nextIdleCheck(agent: TengriAgent, now: number | null) {
  // The controller can defer sleep for ongoing work. Don't present a stale
  // deadline or predict that the workspace will definitely sleep then.
  if (agent.phase !== 'ready' || now === null || !agent.power.idleTimeoutMinutes) return null
  const at = Date.parse(agent.idleDeadline)
  return at > now ? formatAgentDate(agent.idleDeadline, true) : null
}

export function formatAgentDate(value: string, hydrated: boolean): string {
  if (!hydrated || !value) return PLACEHOLDER
  const date = new Date(value)
  if (!Number.isFinite(date.valueOf())) return PLACEHOLDER
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date)
}

export function formatAgentUptime(agent: TengriAgent, now: number | null): string {
  if (now === null || agent.phase !== 'ready') return PLACEHOLDER
  const startedAt = new Date(agent.readyAt || agent.createdAt).valueOf()
  if (!Number.isFinite(startedAt)) return PLACEHOLDER

  const totalMinutes = Math.max(0, Math.floor((now - startedAt) / 60_000))
  const days = Math.floor(totalMinutes / 1_440)
  const hours = Math.floor((totalMinutes % 1_440) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes}m`
  return `${minutes}m`
}

export function formatAgentResources(agent: TengriAgent): string {
  return `${formatQuantity(agent.cpuMillis / 1_000)} CPU · ${formatQuantity(agent.memoryMib / 1_024)} GiB RAM`
}

function formatQuantity(value: number): string {
  if (!Number.isFinite(value)) return PLACEHOLDER
  return String(Math.round(value * 100) / 100)
}
