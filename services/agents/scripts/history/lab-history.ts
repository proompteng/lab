import { execFile } from 'node:child_process'
import { existsSync, watch } from 'node:fs'
import { mkdir, readFile, rename, rmdir, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { capture, digest, isSummary } from '@proompteng/agent-contracts/src/command-history'
import { z } from 'zod'

import { example, recent, type Example } from '../../src/command-history/model'
import { commandStore, noSearchMatches, searchArgs } from '../../src/command-history/store'
import { commandTools } from '../../src/command-history/tools'
import { shellEvent } from './agent-hook'

const home = join(homedir(), '.local/share/lab-history')
const atuin = '/opt/homebrew/bin/atuin'
const address = 'https://atuin.ide-newton.ts.net'
const exec = promisify(execFile)

const toolIntent = 'lab-history-tool-outcome'

async function agentHook() {
  const event = shellEvent(JSON.parse(await Bun.stdin.text()))
  if (!event) return
  const cwd = event.cwd || homedir()
  if (!cwd.startsWith('/')) return
  const options = {
    cwd,
    timeout: 2500,
    env: { ...process.env, PWD: cwd, ATUIN_SESSION: digest(event.author, event.session).slice(0, 32) },
  }
  const { stdout } = await exec(
    atuin,
    [
      'history',
      'start',
      '--author',
      event.author,
      '--author-kind',
      'agent',
      ...(event.exit === undefined ? ['--intent', toolIntent] : []),
      '--',
      event.command,
    ],
    options,
  )
  const id = stdout.trim()
  if (!id) return
  const exit = event.exit ?? (event.failed ? 1 : 0)
  const duration = 'duration' in event ? (event.duration ?? 0) : 0
  await exec(
    atuin,
    ['history', 'end', '--exit', String(exit), '--duration', String(Math.round(duration * 1e6)), id],
    options,
  )
}

const local = async () => {
  const { stdout } = await exec(atuin, searchArgs, {
    timeout: 10000,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ATUIN_SESSION: process.env.ATUIN_SESSION || '00000000000000000000000000000000' },
  }).catch((error) => {
    if (noSearchMatches(error)) return { stdout: '' }
    throw new Error('Could not read the local Atuin history')
  })
  const rows: Example[] = []
  for (const line of stdout.split('\n')) {
    if (!line) continue
    const entry = JSON.parse(line)
    if (entry.deleted_at || !entry.session || !entry.cwd || !entry.id || entry.exit < 0 || entry.duration_ns < 0)
      continue
    const root = entry.cwd.match(/^.*\/lab(?=\/|$)/)?.[0] ?? '/'
    const item = capture(root, {
      id: entry.id,
      command: entry.command,
      cwd: entry.cwd,
      exit: entry.exit,
      toolStatus: entry.intent === toolIntent,
      durationMs: entry.duration_ns > 0 ? Math.round(entry.duration_ns / 1e6) : undefined,
      at: new Date(entry.timestamp).toISOString(),
    })
    if (!item) continue
    const author = example.shape.source.safeParse(entry.author).data
    const source =
      entry.author_kind === 'agent'
        ? author && author !== 'shell' && !author.startsWith('agentrun')
          ? author
          : 'agent'
        : 'shell'
    rows.push({ ...item, source, session: digest('atuin', entry.session) })
  }
  return recent(rows)
}

async function cached() {
  try {
    const body = await readFile(join(home, 'shared.json'), 'utf8')
    return z.array(example).max(5000).parse(JSON.parse(body))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

async function atomic(name: string, contents: string) {
  const path = join(home, name)
  const file = path + '.' + process.pid
  await writeFile(file, contents, { mode: 0o600 })
  await rename(file, path)
}

const client = join(home, 'client')
const store = commandStore(client, address, join(home, 'credentials'), atuin)

async function exchange() {
  const rows = await local()
  const uploaded = join(home, 'uploaded.json')
  const known = new Set(
    existsSync(uploaded) ? z.array(z.string()).parse(JSON.parse(await readFile(uploaded, 'utf8'))) : [],
  )
  const fresh = rows.filter((row) => !known.has(row.id)).reverse()
  let added = 0
  for (let i = 0; i < fresh.length; i += 128) {
    const batch = fresh.slice(i, i + 128)
    added += await store.add(batch)
    for (const row of batch) known.add(row.id)
    await atomic('uploaded.json', JSON.stringify(rows.filter((row) => known.has(row.id)).map((row) => row.id)))
  }
  const shared = await store.read()
  const ids = new Set(rows.map((row) => row.id))
  const suggestions = new Map<string, string>()
  for (const row of shared) {
    if (!isSummary(row.command) && !ids.has(row.id) && !suggestions.has(row.command))
      suggestions.set(
        row.command,
        [
          row.at.slice(0, 19).replace('T', ' '),
          row.source,
          row.toolStatus ? (row.exit ? 'failed' : 'done') : row.exit,
          row.command,
        ].join('\t') + '\0',
      )
  }
  await atomic('shared.json', JSON.stringify(shared))
  await atomic('shared.fzf', [...suggestions.values()].join(''))
  return { added, shared: shared.length, suggestions: suggestions.size }
}

const modified = async (name: string) => {
  try {
    return (await stat(name)).mtimeMs
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw error
  }
}

let database: string | undefined
async function historyPath() {
  if (!database) {
    const { stdout } = await exec(atuin, ['config', 'get', '--resolved', 'db_path'], { timeout: 2500 })
    if (!stdout.startsWith('/')) throw new Error('Could not locate the Atuin history database')
    database = stdout.trim()
  }
  return database
}

async function current() {
  const cachedAt = await modified(join(home, 'shared.json'))
  if (Date.now() - cachedAt >= 8_000) return false
  const db = await historyPath()
  return cachedAt >= Math.max(await modified(db), await modified(db + '-wal'))
}

async function sync(force = false) {
  if (!force && !existsSync(join(client, 'authenticated'))) return
  const lock = join(home, 'sync.lock')
  try {
    await mkdir(lock, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    if (Date.now() - (await modified(lock)) < 300_000) return
    await rmdir(lock)
    await mkdir(lock, { mode: 0o700 })
  }
  try {
    if (!force && (await current())) return
    return await exchange()
  } finally {
    await rmdir(lock)
  }
}

async function examples() {
  const rows = [...(await local()), ...(await cached())]
  return recent([...new Map(rows.map((row) => [row.id, row])).values()])
}

async function serve() {
  let timer: ReturnType<typeof setTimeout> | undefined
  const refresh = () => {
    if (!timer)
      timer = setTimeout(() => {
        timer = undefined
        void sync().catch(() => console.error('Atuin shared history refresh failed'))
      }, 1500)
    timer.unref()
  }
  const databaseFile = await historyPath()
  const name = basename(databaseFile)
  if (existsSync(dirname(databaseFile))) {
    const changes = watch(dirname(databaseFile), { persistent: false }, (_, file) => {
      if (file === name || file === name + '-wal') refresh()
    })
    changes.on('error', () => changes.close())
    process.stdin.once('end', () => changes.close())
  }
  refresh()
  const tools = commandTools(async () => {
    refresh()
    return examples()
  })
  const server = new Server({ name: 'lab_history', version: '1.0.0' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: tools.map((t) => t.definition) }))
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const tool = tools.find((t) => t.definition.name === params.name)
      if (!tool) throw new Error('Unknown tool')
      const result = await tool.call(params.arguments ?? {})
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }
    } catch {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Cannot read command examples. Check the query and local Atuin client.' }],
      }
    }
  })
  await server.connect(new StdioServerTransport())
}

process.umask(0o077)
await mkdir(home, { recursive: true, mode: 0o700 })
switch (process.argv[2]) {
  case 'agent-hook':
    await agentHook().catch(() => console.error('Could not record the agent command in Atuin'))
    console.log('{}')
    break
  case 'mcp':
    await serve()
    break
  case 'query': {
    const tool = commandTools(examples).find((t) => t.definition.name === process.argv[3])
    if (!tool) throw new Error('Unknown command history tool')
    console.log(JSON.stringify(await tool.call({ query: process.argv[4] ?? '' })))
    break
  }
  case 'sync':
    console.log(JSON.stringify((await sync(true)) ?? { busy: true }))
    break
  case 'refresh':
    await sync()
    break
  case 'status': {
    const rows = await local()
    console.log(
      JSON.stringify({
        eligible: rows.length,
        exact: rows.filter((r) => !isSummary(r.command)).length,
        agents: rows.filter((r) => r.source !== 'shell').length,
        distinct: new Set(rows.map((r) => r.command)).size,
        shared: (await cached()).length,
      }),
    )
    break
  }
  default:
    throw new Error('Use mcp, query, status, sync, refresh or agent-hook')
}
