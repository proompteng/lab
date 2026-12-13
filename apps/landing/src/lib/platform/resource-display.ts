const atuinTools: Record<string, string> = {
  search_commands: 'Search shared commands by project or keyword',
  successful_commands: 'Rank commands by past success',
  find_command_fix: 'See what succeeded after a failed command',
  recent_commands: 'Show recent shared commands in Ctrl+R',
  record_commands: 'Automatically share filtered shell and Codex commands',
}

export function connectionToolDescription(tool: { connectorId: string; name: string; description: string }) {
  return tool.connectorId === 'atuin' ? (atuinTools[tool.name] ?? tool.description) : tool.description
}

export function connectionResourceDisplay(name: string, kind: string | undefined) {
  if (kind !== 'kubernetes.namespace') return { name, detail: '' }
  if (name === 'ofz')
    return { name: 'Ofz infrastructure', detail: 'Kubernetes namespace · ofz · Platform authorization service' }
  if (name === 'opencode')
    return { name: 'OpenCode infrastructure', detail: 'Kubernetes namespace · opencode · Development server' }
  return { name, detail: `Kubernetes namespace · ${name}` }
}
