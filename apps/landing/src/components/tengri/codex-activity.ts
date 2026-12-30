import type { SubagentActivity } from './codex-events'
import type { AppPreviewTarget } from '@/lib/tengri/app-preview'
import type { TengriCodexEventKind } from '@/lib/tengri/types'
import { codexOutputImagePaths, type CodexImageGeneration } from '@/lib/tengri/codex-images'
import { parseAgentRunView } from '@/lib/tengri/agent-runs'

export function groupCodexActivity<
  T extends {
    id: string
    kind: TengriCodexEventKind
    text?: string
    imageGeneration?: CodexImageGeneration
    subagent?: SubagentActivity
    appPreview?: AppPreviewTarget | null
  },
>(items: readonly T[]) {
  const groups: {
    id: string
    activity: boolean
    items: (T & { rowKey: string })[]
    subagents?: { id: string; event: SubagentActivity }[]
  }[] = []
  const occurrences = new Map<string, number>()
  for (const source of items) {
    // A call, its progress and its output can share an item ID but land in
    // different groups. Count only matching rows so prepending history or
    // streaming more text into an existing row keeps its identity.
    const base = `${source.kind}:${source.id}`
    const occurrence = occurrences.get(base) ?? 0
    occurrences.set(base, occurrence + 1)
    const item = { ...source, rowKey: `${occurrence}:${base}` }
    const previous = groups.at(-1)
    if (item.subagent) {
      const entry = { id: item.id, event: item.subagent }
      if (previous?.subagents) {
        previous.items.push(item)
        previous.subagents.push(entry)
      } else groups.push({ id: item.id, activity: false, items: [item], subagents: [entry] })
      continue
    }
    const isTool = item.kind === 'tool-call' || item.kind === 'tool-output'
    const activity =
      !item.imageGeneration &&
      !item.appPreview &&
      (item.kind === 'file-diff' ||
        (isTool &&
          !codexOutputImagePaths(item.text ?? '').length &&
          (item.kind !== 'tool-output' || !parseAgentRunView(item.text))))
    if (activity && previous?.activity) previous.items.push(item)
    else groups.push({ id: item.id, activity, items: [item] })
  }
  return groups
}

export function codexActivityTitle(kind: TengriCodexEventKind, text: string) {
  const firstLine = text.trim().split('\n')[0]
  const github = /^(?:codex_apps\/)?github[._]([a-z_]+)(?: · (.*))?$/.exec(firstLine)
  if (github) {
    const action = github[1].replaceAll('_', ' ')
    return {
      text: `GitHub · ${action[0].toUpperCase()}${action.slice(1)}${github[2] ? ` · ${github[2]}` : ''}`,
      icon: 'tool' as const,
    }
  }
  if (kind !== 'tool-call')
    return { text: firstLine.replace(/^[✓✔]\s+/, '') || 'Command output', icon: 'terminal' as const }
  const shell = /^(?:\/bin\/)?(?:bash|sh|zsh) -[a-z]*c (['"])(.*)\1$/.exec(firstLine)
  const command = shell?.[2] ?? firstLine
  const read = /^cat\s+(?:--\s+)?([^\s;&|]+)$/.exec(command)
  if (read)
    return {
      text: `Read ${read[1]
        .replace(/^['"]|['"]$/g, '')
        .split('/')
        .at(-1)}`,
      icon: 'file' as const,
    }
  if (/^(?:rg|grep|find)\s/.test(command)) return { text: `Searched ${command}`, icon: 'search' as const }
  if (shell || /^(?:pwd|git|ls|cat|sed|bun|npm|cargo|go|python3?|curl)\b/.test(command)) {
    return { text: `Ran ${command}`, icon: 'terminal' as const }
  }
  return { text: command || 'Used a tool', icon: 'tool' as const }
}
