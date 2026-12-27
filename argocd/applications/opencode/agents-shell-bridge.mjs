import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'

const [endpointArg, tokenPath] = process.argv.slice(2)
if (!endpointArg || !tokenPath) {
  process.stderr.write('usage: agents-shell-bridge.mjs <mcp-url> <token-path>\n')
  process.exit(1)
}

const endpoint = new URL(endpointArg)
const TIMEOUT_MS = 1_830_000

const readToken = async () => {
  const token = (await readFile(tokenPath, 'utf8')).trim()
  if (!token || token.length > 16_384) throw new Error('projected MCP identity token is invalid')
  return token
}

const writeLine = (payload) => {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

const postWithProjectedToken = async (body) => {
  const send = async () =>
    fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${await readToken()}`,
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })

  const response = await send()
  if (response.status !== 401) return response
  await response.body?.cancel().catch(() => undefined)
  return send()
}

const forwardLine = async (rawLine) => {
  const line = rawLine.trim()
  if (!line) return

  let parsed
  try {
    parsed = JSON.parse(line)
  } catch {
    return
  }

  const hasId = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.id !== undefined && parsed.id !== null

  try {
    const response = await postWithProjectedToken(line)
    if (response.status === 202 || response.status === 204) {
      await response.body?.cancel().catch(() => undefined)
      return
    }
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
    const text = await response.text()
    if (!response.ok) {
      if (hasId) {
        writeLine({
          jsonrpc: '2.0',
          id: parsed.id,
          error: { code: -32000, message: `agents-shell HTTP ${response.status}` },
        })
      }
      return
    }
    if (!text.trim()) return

    if (contentType.includes('text/event-stream')) {
      for (const chunk of text.split(/\r?\n/)) {
        if (!chunk.startsWith('data:')) continue
        const data = chunk.slice(5).trim()
        if (!data) continue
        try {
          writeLine(JSON.parse(data))
        } catch {
          // ignore non-JSON SSE control frames
        }
      }
      return
    }

    writeLine(JSON.parse(text))
  } catch (error) {
    if (hasId) {
      writeLine({
        jsonrpc: '2.0',
        id: parsed.id,
        error: {
          code: -32000,
          message: error instanceof Error ? error.message : 'agents-shell bridge request failed',
        },
      })
    }
  }
}

const inflight = new Set()
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

rl.on('line', (line) => {
  const task = forwardLine(line).finally(() => inflight.delete(task))
  inflight.add(task)
})

rl.once('close', () => {
  void Promise.allSettled(inflight).finally(() => process.exit(0))
})

process.once('SIGTERM', () => process.exit(0))
process.once('SIGINT', () => process.exit(0))
