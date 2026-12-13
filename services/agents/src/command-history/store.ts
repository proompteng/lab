import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { example, recent, type Example } from './model'

const exec = promisify(execFile)
export type CommandHistory = {
  add: (rows: Example[]) => Promise<number>
  read: () => Promise<Example[]>
}

export const searchArgs = [
  'search',
  '--filter-mode',
  'global',
  '--include-duplicates',
  '--limit',
  '5000',
  '--style',
  'ndjson',
  '--',
  '',
]
// Atuin search exits 1 with neither output stream populated when there are no matches.
export const noSearchMatches = (error: unknown) =>
  error instanceof Error &&
  'code' in error &&
  error.code === 1 &&
  'stdout' in error &&
  error.stdout === '' &&
  'stderr' in error &&
  error.stderr === ''

const metadata = example.omit({ command: true, source: true, exit: true })
const prefix = 'lab-history-v1 '
export const decode = (output: string) => {
  const rows: Example[] = []
  for (const line of output.split('\n')) {
    if (!line) continue
    const entry = JSON.parse(line)
    if (entry.deleted_at || typeof entry.intent !== 'string' || !entry.intent.startsWith(prefix)) continue
    try {
      const info = metadata.parse(JSON.parse(entry.intent.slice(prefix.length)))
      rows.push(example.parse({ ...info, command: entry.command, source: entry.author, exit: entry.exit }))
    } catch {
      // A corrupt or foreign record must never become a shell suggestion.
      continue
    }
  }
  return recent([...new Map(rows.map((row) => [row.id, row])).values()])
}

// Each replica owns one disposable Atuin client. The encrypted server is the durable copy.
// Never inherit a workstation's session, user, host, sync destination or private history paths.
export function commandStore(home: string, address: string, secrets: string, binary = 'atuin'): CommandHistory {
  const configDir = join(home, 'config')
  const marker = join(home, 'authenticated')
  let rebuildHistory = false
  const run = async (args: string[], env: Record<string, string> = {}) => {
    try {
      const { stdout, stderr } = await exec(binary, args, {
        cwd: '/',
        timeout: 15_000,
        maxBuffer: 12 * 1024 * 1024,
        env: {
          PATH: process.env.PATH,
          SSL_CERT_FILE: process.env.SSL_CERT_FILE,
          HOME: home,
          // SQLite spills large downloads to disk. The gateway's root filesystem is read-only.
          TMPDIR: home,
          XDG_CONFIG_HOME: home,
          XDG_DATA_HOME: join(home, 'data'),
          XDG_CACHE_HOME: join(home, 'cache'),
          ATUIN_CONFIG_DIR: configDir,
          ATUIN_SESSION: '00000000000000000000000000000000',
          ATUIN_HOST_NAME: 'shared',
          ATUIN_HOST_USER: 'history',
          ...env,
        },
      })
      // Atuin 18.28 can return success after storing a page without indexing it.
      if (
        stderr.includes('failed to build history') ||
        (args[0] === 'sync' && stdout.includes('failed to build history'))
      )
        rebuildHistory = true
      return stdout
    } catch (error) {
      if (args[0] === 'search' && noSearchMatches(error)) return ''
      throw new Error('Atuin client failed during ' + args[0])
    }
  }
  let ready = false
  let lastSync = 0
  let pending = Promise.resolve()
  const serialize = <T>(work: () => Promise<T>) => {
    const result = pending.then(work)
    pending = result.then(
      () => {},
      () => {},
    )
    return result
  }
  const sync = async () => {
    await run(['sync'])
    if (rebuildHistory) {
      await run(['store', 'rebuild', 'history'])
      rebuildHistory = false
    }
    lastSync = Date.now()
  }
  const read = async () => {
    if (!ready) {
      await mkdir(configDir, { recursive: true, mode: 0o700 })
      const authenticated = await readFile(marker, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        return null
      })
      if (authenticated !== null && authenticated !== address) throw new Error('Atuin sync address changed')
      await writeFile(
        join(configDir, 'config.toml'),
        ['auto_sync = false', 'update_check = false', 'sync_address = ' + JSON.stringify(address), ''].join('\n'),
        { mode: 0o600 },
      )
      if (authenticated === null) {
        const credential = async (name: string) => (await readFile(join(secrets, name), 'utf8')).trim()
        await run(['account', 'login', '--username', 'lab-history'], {
          ATUIN_PASSWORD: await credential('password'),
          ATUIN_ENCRYPTION_KEY: await credential('key'),
        })
        await writeFile(marker, address, { mode: 0o600 })
      }
      ready = true
    }
    if (Date.now() - lastSync > 5000) await sync()
    return decode(await run(searchArgs))
  }
  return {
    read: () => serialize(read),
    add: (rows) =>
      serialize(async () => {
        const valid = recent(z.array(example).max(128).parse(rows))
        const known = new Set((await read()).map((row) => row.id))
        let added = 0
        for (const row of valid.reverse()) {
          if (known.has(row.id)) continue
          const id = (
            await run(
              [
                'history',
                'start',
                '--author',
                row.source,
                '--author-kind',
                row.source === 'shell' || row.source === 'tengri-shell' ? 'user' : 'agent',
                '--intent',
                prefix +
                  JSON.stringify({
                    id: row.id,
                    cwd: row.cwd,
                    session: row.session,
                    at: row.at,
                    durationMs: row.durationMs,
                    toolStatus: row.toolStatus,
                  }),
                '--',
                row.command,
              ],
              { ATUIN_SESSION: row.session.slice(0, 32) },
            )
          ).trim()
          if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('Atuin failed to start command')
          await run([
            'history',
            'end',
            '--exit',
            String(row.exit),
            '--duration',
            String((row.durationMs ?? 0) * 1_000_000),
            id,
          ])
          known.add(row.id)
          added++
        }
        if (added) {
          lastSync = 0
          await sync()
        }
        return added
      }),
  }
}
