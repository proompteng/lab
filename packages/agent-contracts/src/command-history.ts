import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { relative } from 'node:path'

export const memoryMcpUrl = (value: string) => {
  const url = new URL(value)
  if (
    url.pathname !== '/mcp' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' &&
        (url.hostname.endsWith('.svc.cluster.local') || url.hostname.endsWith('.svc') || url.hostname === '127.0.0.1'))
    )
  )
    throw new Error('Memory MCP requires a credential-free HTTPS or cluster-local /mcp URL')
  return url
}

// Only complete, reproducible invocations. Removing arbitrary shell arguments would change their meaning.
const commands = [
  /^git (?:status(?: --short| -sb| --branch| --porcelain){0,2}|diff(?: --stat| --check| --cached| --name-only| --staged){0,2}|branch --show-current|rev-parse (?:HEAD|--show-toplevel)|log --oneline(?: -[1-9]\d?)?|show --stat)$/,
  /^(?:bun|pnpm|npm|yarn)(?: run)?(?: --filter @proompteng\/(?:agents|codex|otel|agentctl|agent-contracts|temporal-bun-sdk|scripts|ui|jangar))? (?:test|test:unit|test:integration|typecheck|tsc|lint|lint:oxlint|build|check|format:check)(?: --run| --noEmit| --check)?$/,
  /^(?:bunx |bun run |pnpm exec |\.\/node_modules\/\.bin\/)?(?:vitest run(?: --config vitest\.config\.ts)?|tsc --noEmit(?: -p tsconfig\.json)?|oxfmt --check (?:src|src scripts|\.)|oxlint (?:src|\.))$/,
  /^(?:go (?:test|vet|build) \.\/\.\.\.|cargo (?:test|check|build|clippy)(?: --workspace)?|(?:uv run |python3? -m )?pytest(?: -q)?|make (?:test|build|lint|check)|pwd|ls(?: -la)?|rg --files)$/,
  /^git (?:pull(?: --ff-only)?|fetch(?: --all| --prune| origin(?: main)?)?|log|log -1(?: --oneline)?|status -s|ls-files|remote -v|branch(?: -a)?|switch main|checkout main)$/,
  /^(?:k|kubectl) (?:config (?:current-context|get-contexts)|top (?:nodes|pods)|(?:-n (?:agents|synthesis|argocd|kargo|kube-system|default|jangar|temporal) )?get (?:pods?|po|nodes?|no|namespaces|ns|services|svc|deployments?|deploy|jobs?|agentruns?|events|all|pvc|ingress)(?: -A| -o wide| --all-namespaces| -n (?:agents|synthesis|argocd|kargo|kube-system|default|jangar|temporal)){0,2})$/,
  /^(?:bun|pnpm|yarn|npm) (?:install(?: --frozen-lockfile)?|(?:run )?(?:dev|build|start|test|lint|format|typecheck))$/,
  /^(?:gh (?:pr (?:list|status|checks|view)|run list|auth status)|docker (?:ps(?: -a)?|images|compose ps)|brew (?:list|outdated|update)|(?:bun|pnpm|node|npm|go|python3|git|codex|kubectl|helm|atuin) --version)$/,
  /^(?:cat (?:package\.json|AGENTS\.md|README\.md|tsconfig\.json)|ls (?:-al|-lah|src|services|packages)|(?:cd (?:services\/agents|services\/anypi|packages\/agent-contracts) && )?(?:bunx |bun run |\.\/node_modules\/\.bin\/)?vitest run(?: --config vitest\.config\.ts)?(?: src\/(?:runner|memory-mcp|command-history|server\/agents-controller)\/(?:telemetry|server|tools|store|command-history|job-runtime|agy-cli|codex-app-server)\.test\.ts){1,5})$/,
]

export const commandDirectory =
  /^(?:\.|services\/(?:nanoagent|tengri|relay|ofz)|apps\/landing|(?:services|packages)\/(?:agents|codex|otel|agentctl|agent-contracts|temporal-bun-sdk|scripts|ui|jangar)|charts\/agents|argocd\/applications\/agents)$/
const tools = new Set(
  (
    'git gh kubectl k helm kustomize argocd docker podman terraform tofu nix mise bun bunx pnpm npm npx yarn ' +
    'python python3 uv pip pytest go cargo rustc node deno tsc vitest oxlint oxfmt make just bazel rg grep sed awk jq yq ' +
    'cat head tail wc cut sort uniq find fd ls pwd cd z mkdir cp mv rm touch chmod stat diff file curl ssh rsync ' +
    'apt brew codex opencode pi agy atuin tmux bash sh zsh'
  ).split(' '),
)
const operations = new Set(
  (
    'status diff show branch add commit log clone pull push fetch merge rebase switch checkout restore worktree ' +
    'ls-files rev-parse pr run install update typecheck lint build test check format dev exec get describe list logs apply ' +
    'config rollout sync template version port-forward'
  ).split(' '),
)
const summaryPrefix = '[redacted] '
export const isSummary = (value: string) => value.startsWith(summaryPrefix)
const validLabel = (name: string) => {
  const [tool, operation, ...extra] = name.split(' ')
  return tools.has(tool) && (operation === undefined || operations.has(operation)) && !extra.length
}
export function isSharedCommand(value: string) {
  if (!isSummary(value)) return commands.some((pattern) => pattern.test(value))
  const labels = value.slice(summaryPrefix.length).split(' | ')
  return labels.length <= 5 && ((labels.length === 1 && labels[0] === 'shell') || labels.every(validLabel))
}

// Never include unknown words in a summary. Even an executable name can contain a credential.
export function normalizeCommand(raw: unknown) {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const bounded = raw.slice(0, 4096)
  const unwrapped = /^(?:\/(?:usr\/)?bin\/)?(?:zsh|bash|sh) -l?c (['"])(.*)\1$/s.exec(bounded)?.[2] ?? bounded
  const value = unwrapped.trim().replace(/ +/g, ' ')
  if (raw.length <= 4096 && value.length <= 200 && isSharedCommand(value)) return value
  const labels: string[] = []
  for (const part of unwrapped.split('<<', 1)[0].split(/[;|\n&]+/)) {
    const [executable, operation] = part.trim().split(/\s+/, 2)
    const tool = executable.split('/').at(-1)
    if (!tool || !tools.has(tool)) continue
    labels.push(operations.has(operation) ? tool + ' ' + operation : tool)
    if (labels.length === 5) break
  }
  return summaryPrefix + (labels.join(' | ') || 'shell')
}

export const digest = (...ids: string[]) => createHash('sha256').update(JSON.stringify(ids)).digest('hex')

export type CommandSample = {
  id: string
  command: string
  cwd: string
  exit: number
  toolStatus?: true
  at: string
  durationMs: number | null
}

export function capture(
  root: string,
  item: {
    id: string
    command: unknown
    cwd: unknown
    exit: unknown
    toolStatus?: boolean
    durationMs?: number
    at: string
  },
): CommandSample | null {
  const command = normalizeCommand(item.command)
  const { exit, durationMs } = item
  if (!command || !root || !item.id || typeof item.cwd !== 'string' || !item.cwd.startsWith('/')) return null
  if (typeof exit !== 'number' || !Number.isInteger(exit) || exit < 0 || exit > 255) return null
  if (durationMs !== undefined && (!Number.isInteger(durationMs) || durationMs < 0 || durationMs > 86_400_000))
    return null
  const cwd = relative(root, item.cwd) || '.'
  return {
    id: digest(item.id),
    command,
    cwd: commandDirectory.test(cwd) ? cwd : 'other',
    exit,
    ...(item.toolStatus ? { toolStatus: true } : {}),
    durationMs: durationMs ?? null,
    at: item.at,
  }
}

export function createCommandRecorder(root: string | null | undefined, env: NodeJS.ProcessEnv = process.env) {
  if (env.AGENTS_COMMAND_HISTORY !== 'enabled' || !env.AGENTS_MEMORY_MCP_URL || !env.AGENTS_MEMORY_MCP_TOKEN_PATH)
    return
  const workspace = root || process.cwd()
  const url = new URL('/command-events', memoryMcpUrl(env.AGENTS_MEMORY_MCP_URL))
  const tokenPath = env.AGENTS_MEMORY_MCP_TOKEN_PATH
  const pending: CommandSample[] = []
  let sending: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const flush = async (signal?: AbortSignal) => {
    if (timer) clearTimeout(timer)
    timer = undefined
    if (sending) await sending
    if (!pending.length || signal?.aborted || sending) return
    const send = async () => {
      const timeout = AbortSignal.timeout(4000)
      const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout
      try {
        const token = (await readFile(tokenPath, { encoding: 'utf8', signal: deadline })).trim()
        if (!token) throw new Error('Empty projection')
        while (pending.length) {
          const items = pending.slice(0, 32)
          const response = await fetch(url, {
            method: 'POST',
            redirect: 'error',
            signal: deadline,
            headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
            body: JSON.stringify({ items }),
          })
          await response.body?.cancel()
          if (!response.ok) throw new Error('Command history unavailable')
          pending.splice(0, items.length)
        }
      } catch {
        console.warn('[agent-runner] Could not publish command examples')
      }
    }
    sending = send().finally(() => {
      sending = undefined
    })
    await sending
  }
  return {
    record(item: Record<string, unknown>, id: string, at: string, durationMs?: number) {
      const row = capture(workspace, {
        id,
        at,
        durationMs,
        cwd: item.cwd ?? workspace,
        command: item.command,
        exit: item.exitCode,
        toolStatus: item.toolStatus === true,
      })
      if (!row) return
      if (pending.length >= 128) {
        console.warn('[agent-runner] Command history buffer full')
        return
      }
      pending.push(row)
      if (!timer) timer = setTimeout(() => void flush(), 3000)
    },
    flush,
  }
}
