import { swarmTools } from './mcp'

// This small ESM module is mounted read-only, so every runner gets the same tool
// definitions and rotates its token on each call without a provider image dependency.
export const swarmRunnerScript =
  'export const tools = ' +
  JSON.stringify(swarmTools) +
  '\n' +
  String.raw`
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

const env = process.env
const endpoint = () => {
  const url = new URL('/v1/swarms/' + encodeURIComponent(env.AGENTS_SWARM_NAME) + '/mcp', env.AGENTS_SWARM_URL)
  url.searchParams.set('namespace', env.AGENT_RUN_NAMESPACE)
  return url
}

async function forward(message, signal) {
  const waiting = message.method === 'tools/call' && message.params?.name === 'swarm_wait'
  for (;;) {
    signal?.throwIfAborted()
    const token = (await readFile(env.AGENTS_SWARM_TOKEN_PATH, 'utf8')).trim()
    let response
    try {
      response = await fetch(endpoint(), {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + token,
          'x-agent-run-name': env.AGENT_RUN_NAME,
          'x-agent-run-uid': env.AGENT_RUN_UID,
          'x-swarm-uid': env.AGENTS_SWARM_UID,
          ...(env.AGENTS_SWARM_WORKSPACE_UID ? { 'x-swarm-workspace-uid': env.AGENTS_SWARM_WORKSPACE_UID } : {}),
          ...(env.AGENTS_SWARM_ATTEMPT ? { 'x-swarm-attempt': env.AGENTS_SWARM_ATTEMPT } : {}),
          ...(env.AGENTS_SWARM_OPERATION_ID ? { 'x-swarm-operation-id': env.AGENTS_SWARM_OPERATION_ID } : {}),
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify(message),
        redirect: 'error',
        signal,
      })
    } catch (error) {
      if (!waiting || signal?.aborted) throw error
      await sleep(2000, undefined, { signal })
      continue
    }
    if (response.status === 202 || response.status === 204) return undefined
    if (!response.ok) {
      await response.body?.cancel()
      if (waiting && response.status === 503) { await sleep(2000, undefined, { signal }); continue }
      throw new Error('Swarm gateway returned HTTP ' + response.status)
    }
    const envelope = await response.json()
    if (waiting && envelope.result?.structuredContent?.timedOut === true) continue
    if (waiting && envelope.result?.isError && envelope.result.structuredContent?.status === 503) {
      await sleep(2000, undefined, { signal })
      continue
    }
    return envelope
  }
}

export async function callSwarm(name, args, signal) {
  const envelope = await forward({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
  }, signal)
  const result = envelope?.result
  if (envelope?.error || !result) throw new Error('Swarm tool returned no result')
  if (result.isError) throw new Error(result.content?.[0]?.text ?? 'Swarm tool failed')
  return { content: result.content, details: result.structuredContent }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const pending = new Map()
  const write = (message) => process.stdout.write(JSON.stringify(message) + '\n')
  lines.on('line', (line) => {
    let message
    try { message = JSON.parse(line) } catch { return }
    if (message?.method === 'notifications/cancelled') {
      pending.get(message.params?.requestId)?.abort()
      return
    }
    if (message?.id === undefined) return
    const controller = new AbortController()
    pending.set(message.id, controller)
    void forward(message, controller.signal).then((result) => {
      if (result && !controller.signal.aborted) write(result)
    }).catch(() => {
      if (!controller.signal.aborted)
        write({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Swarm gateway unavailable' } })
    }).finally(() => pending.delete(message.id))
  })
  lines.on('close', () => {
    for (const controller of pending.values()) controller.abort()
  })
}
`
