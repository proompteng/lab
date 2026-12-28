import { reportBrowserFailure } from '@/lib/observability/client'
import type { TengriTerminalSession, TengriTerminalTicket } from '@/lib/tengri/types'
import { runTengriAction } from '../client'
import {
  buildTerminalWebSocketUrl,
  parseTerminalControlFrame,
  parseTerminalOutputFrame,
  terminalTicketProtocol,
} from '../terminal-protocol'
import { githubCommand, ReviewExchange, type GitHubCall, type GitHubResult } from './cli-protocol'

export type ReviewAccount = { agentId: string; userId: string }

// Limit a desktop to one short-lived GitHub CLI session at a time. The
// remaining terminal slots stay available for interactive workspace use.
let previous: Promise<void> = Promise.resolve()
export async function workspaceGitHub(account: ReviewAccount, calls: GitHubCall[], signal: AbortSignal) {
  signal.throwIfAborted()
  const waiting = previous
  let release!: () => void
  previous = new Promise<void>((resolve) => {
    release = resolve
  })
  await waiting
  try {
    return await exchangeCalls(account, calls, signal)
  } finally {
    release()
  }
}

// Never attach to a user terminal, reconnect, or replay an interrupted write.
async function exchangeCalls(account: ReviewAccount, calls: GitHubCall[], signal: AbortSignal) {
  const { agentId, userId } = account
  let send: (data: string) => void
  const exchange = new ReviewExchange(userId, calls, (data) => send(data))
  const creationId = 'review-' + crypto.randomUUID()
  const size = { columns: 120, rows: 32 }
  signal.throwIfAborted()
  const session = await runTengriAction<TengriTerminalSession>(
    { action: 'create-terminal', agentId, creationId, cwd: '/workspace', ...size },
    AbortSignal.timeout(15_000),
  )
  if (session.creationId !== creationId || session.attached)
    throw new Error('Couldn’t start an isolated GitHub CLI session.')
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(43_000)])
  try {
    const ticket = await runTengriAction<TengriTerminalTicket>(
      { action: 'terminal-ticket', agentId, terminalId: session.id },
      deadline,
    )
    deadline.throwIfAborted()
    const url = buildTerminalWebSocketUrl(ticket.websocketUrl, { ...size, reconnectToken: '', sequence: 0 })
    const protocol = terminalTicketProtocol(ticket.ticket)
    const socket = new WebSocket(url, [protocol])
    socket.binaryType = 'arraybuffer'
    const lost = () =>
      new Error(
        calls.some((c) => c.method)
          ? 'Connection lost. Check GitHub before resubmitting your feedback.'
          : 'Workspace GitHub disconnected. Try again.',
      )
    let stop = () => socket.close()
    try {
      return await new Promise<GitHubResult[]>((resolve, reject) => {
        let started = false,
          sequence = 0
        stop = () => {
          reject(lost())
          socket.close()
        }
        const encoder = new TextEncoder()
        send = (data: string) => {
          const bytes = encoder.encode(data)
          for (let i = 0; i < bytes.length; i += 4096) socket.send(bytes.subarray(i, i + 4096))
        }
        deadline.addEventListener('abort', stop, { once: true })
        socket.onclose = () => reject(lost())
        socket.onerror = stop
        socket.onopen = () => {
          if (socket.protocol !== protocol) return stop()
          socket.send(JSON.stringify({ type: 'resize', cols: size.columns, rows: size.rows }))
        }
        socket.onmessage = (event: MessageEvent<unknown>) => {
          if (deadline.aborted || socket.protocol !== protocol) return stop()
          if (typeof event.data === 'string') {
            const control = parseTerminalControlFrame(event.data)
            if (control?.type === 'pong') return
            if (control?.type !== 'ready' || started) return stop()
            started = true
            send(githubCommand)
          } else if (event.data instanceof ArrayBuffer) {
            const frame = parseTerminalOutputFrame(event.data)
            if (!frame || frame.sequence !== sequence + 1) return stop()
            sequence = frame.sequence
            try {
              const result = exchange.receive(frame.payload)
              if (result) resolve(result)
            } catch (error) {
              reject(error)
            }
          } else stop()
        }
      })
    } finally {
      deadline.removeEventListener('abort', stop)
      socket.close()
    }
  } finally {
    // The terminal normally exits before this cleanup reaches the guest.
    // TerminateTerminal is idempotent for a session that has already exited.
    try {
      await runTengriAction(
        { action: 'terminate-terminal', agentId, terminalId: session.id },
        { keepalive: true, signal: AbortSignal.timeout(10_000) },
      )
    } catch {
      // A cleanup timeout must not turn an acknowledged GitHub post into
      // an invitation to resubmit it. The command also has a hard timeout.
      reportBrowserFailure('review.terminal_cleanup')
    }
  }
}
