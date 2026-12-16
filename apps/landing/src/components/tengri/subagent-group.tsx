'use client'

import { ChevronRight, UsersRound } from 'lucide-react'
import { useId, useState } from 'react'
import type { SubagentActivity } from './codex-events'

const operations = new Map(
  Object.entries({
    spawnAgent: 'Start subagent',
    wait: 'Wait for results',
    sendInput: 'Send input',
    resumeAgent: 'Resume subagent',
    closeAgent: 'Close subagent',
    sendMessage: 'Send message',
    followupTask: 'Assign follow-up',
    interruptAgent: 'Interrupt subagent',
    listAgents: 'List subagents',
  }),
)
const labels = new Map(
  Object.entries({
    started: 'Started',
    interacted: 'Interaction',
    interrupted: 'Interrupted',
    completed: 'Completed',
    pendingInit: 'Starting',
    running: 'Running',
    errored: 'Error',
    shutdown: 'Closed',
    notFound: 'Unavailable',
    inProgress: 'In progress',
    failed: 'Failed',
  }),
)

export function subagentNames(items: { subagent?: SubagentActivity }[]) {
  const names = new Map<string, string>()
  for (const { subagent } of items) {
    if (!subagent) continue
    for (const { id, path } of subagent.agents) {
      if (path) names.set(id, path.replace(/^\/root\//, ''))
      else if (!names.has(id)) names.set(id, 'Agent ' + (names.size + 1))
    }
  }
  return names
}

function Status({ value }: { value: string }) {
  const color =
    value === 'completed'
      ? 'text-emerald-300'
      : ['errored', 'failed', 'notFound'].includes(value)
        ? 'text-rose-300'
        : value === 'interrupted'
          ? 'text-amber-200'
          : 'text-zinc-400'
  return <span className={`shrink-0 text-copy-12 ${color}`}>{labels.get(value) ?? 'Unknown'}</span>
}

type Entry = { id: string; event: SubagentActivity }
type Agent = { status: string; task: string; model: string; messages: Set<string> }

function groupByAgent(events: Entry[]) {
  const agents = new Map<string, Agent>()
  for (const { event } of events) {
    for (const { id, status, message } of event.agents) {
      const agent = agents.get(id) ?? { status: '', task: '', model: '', messages: new Set<string>() }
      if (status && (status !== 'interacted' || !agent.status)) agent.status = status
      if (event.action === 'spawnAgent') agent.task = event.prompt
      if (event.model) agent.model = event.model
      if (message) agent.messages.add(message)
      agents.set(id, agent)
    }
  }
  return agents
}

function overallStatus(events: Entry[], agents: Map<string, Agent>) {
  // Returning from a tool call does not mean the subagent has finished.
  const last = events.at(-1)?.event.status
  if (last === 'failed' || last === 'interrupted' || last === 'inProgress') return last
  const statuses = new Set(Array.from(agents.values(), (agent) => agent.status))
  if (statuses.has('errored')) return 'errored'
  if (statuses.has('running')) return 'running'
  return statuses.size === 1 ? statuses.values().next().value : ''
}

export function SubagentGroup({ events, names }: { events: Entry[]; names: ReadonlyMap<string, string> }) {
  const [expanded, setExpanded] = useState(false)
  const id = useId()
  const agents = groupByAgent(events)
  const summary = overallStatus(events, agents)
  const title = agents.size === 1 ? 'Subagent' : agents.size > 1 ? agents.size + ' subagents' : 'Subagents'
  const named = Array.from(agents.keys(), (key) => names.get(key)).filter(Boolean)
  const history = (
    <ol className="space-y-1.5 py-1.5">
      {events.map(({ id, event }) => {
        const action = operations.get(event.action) ?? (event.action ? 'Agent action' : 'Status update')
        const receivers = event.agents.map((agent) => names.get(agent.id)).filter(Boolean)
        const showsTask = event.action === 'spawnAgent' && event.agents.length > 0
        return (
          <li key={id}>
            <div className="flex flex-wrap items-baseline gap-x-2 text-copy-12 text-zinc-400">
              <span>{action}</span>
              {receivers.length > 0 && <span>{receivers.join(', ')}</span>}
              <Status value={event.status} />
            </div>
            {!showsTask && event.prompt && <p className="whitespace-pre-wrap">{event.prompt}</p>}
            {!event.agents.length && event.model && <p className="text-copy-12 text-zinc-400">{event.model}</p>}
          </li>
        )
      })}
    </ol>
  )
  return (
    <div className="min-w-0 py-1">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={id}
        onClick={() => setExpanded((value) => !value)}
        className="flex min-h-7 max-w-full items-center gap-2 rounded-md px-1 text-label-14 text-zinc-300 outline-none hover:text-zinc-100 focus-visible:ring-1 focus-visible:ring-blue-400 [@media(pointer:coarse)]:min-h-11"
      >
        <UsersRound aria-hidden className="size-4 shrink-0 text-zinc-400" />
        <span className="truncate">
          {title}
          {named.length ? ' · ' + named.join(', ') : ''}
        </span>
        {summary && <Status value={summary} />}
        <ChevronRight
          aria-hidden
          className={`size-3.5 shrink-0 text-zinc-400 motion-safe:transition-transform ${expanded ? 'rotate-90' : ''}`}
        />
      </button>
      <div
        id={id}
        hidden={!expanded}
        className="mt-1.5 ml-3 space-y-2 border-l border-zinc-700/70 pl-4 text-copy-14 wrap-anywhere text-zinc-300"
      >
        {expanded &&
          (agents.size ? (
            <>
              <ul aria-label="Subagent activity" className="space-y-3">
                {Array.from(agents, ([key, { status, task, model, messages }]) => (
                  <li key={key} className="space-y-1">
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      <span className="font-medium text-zinc-100">{names.get(key)}</span>
                      {status && <Status value={status} />}
                      {model && <span className="text-copy-12 text-zinc-400">{model}</span>}
                    </div>
                    {task && <p className="whitespace-pre-wrap text-zinc-400">{task}</p>}
                    {Array.from(messages, (message) => (
                      <p key={message} className="whitespace-pre-wrap">
                        {message}
                      </p>
                    ))}
                  </li>
                ))}
              </ul>
              <details className="group/trace">
                <summary className="flex w-fit list-none items-center gap-1 rounded-sm text-copy-12 text-zinc-400 outline-none hover:text-zinc-200 focus-visible:ring-1 focus-visible:ring-blue-400">
                  Activity
                  <ChevronRight aria-hidden className="size-3 group-open/trace:rotate-90" />
                </summary>
                {history}
              </details>
            </>
          ) : (
            history
          ))}
      </div>
    </div>
  )
}
