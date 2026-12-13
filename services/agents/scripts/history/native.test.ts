import { linkSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { digest } from '@proompteng/agent-contracts/src/command-history'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { Example } from '../../src/command-history/model'
import { indexHistory } from './native'

let dir: string
let personal: string
let target: string

function open(path: string, sql: string) {
  const db = new DatabaseSync(path)
  try {
    db.exec(sql)
    return db.prepare('SELECT command, author, author_kind, hostname FROM history ORDER BY timestamp').all()
  } finally {
    db.close()
  }
}

const remote: Example = {
  id: digest('remote'),
  at: '2026-12-13T02:00:00.000Z',
  command: 'bun --version',
  durationMs: 50,
  exit: 0,
  session: digest('session'),
  cwd: '.',
  source: 'agentrun-google',
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'atuin-index-'))
  personal = join(dir, 'personal.db')
  target = join(dir, 'search.db')
  for (const path of [personal, target]) {
    open(
      path,
      `CREATE TABLE history(
      id TEXT PRIMARY KEY, timestamp INTEGER, duration INTEGER, exit INTEGER, command TEXT,
      cwd TEXT, session TEXT, hostname TEXT, deleted_at INTEGER, author TEXT,
      intent TEXT, shell TEXT, author_kind INTEGER, UNIQUE(timestamp,cwd,command)
    )`,
    )
  }
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('shows completed commands in native Atuin and keeps the original database unchanged', () => {
  const original = open(
    personal,
    `INSERT INTO history
    (id, timestamp, duration, exit, command, cwd, session, hostname, deleted_at, author, author_kind) VALUES
    ('human', 1, 12, 0, 'local only', '.', 'aa', 'local', NULL, 'user', 1),
    ('agent', 2, 20, 1, 'local agent', '.', 'bb', 'local', NULL, 'codex', 2),
    ('removed', 3, 20, 0, 'removed', '.', 'bb', 'local', 7, 'codex', 2),
    ('open', 4, -1, -1, 'running', '.', 'bb', 'local', NULL, 'codex', 2)`,
  )
  const shared = [
    remote,
    { ...remote, id: digest('agent'), command: '[redacted] shell' },
    { ...remote, id: digest('other'), command: '[redacted] uv run | git status' },
  ]
  expect(indexHistory(target, personal, shared)).toBe(2)
  indexHistory(target, personal, shared)
  expect(open(target, '')).toEqual([
    { command: 'local only', author: 'user', author_kind: 1, hostname: 'local' },
    { command: 'local agent', author: 'codex', author_kind: 1, hostname: 'local' },
    { command: 'bun --version', author: 'agentrun-google', author_kind: 1, hostname: 'shared:agentrun-google' },
    {
      command: '# [summary] agentrun-google uv run / git status',
      author: 'agentrun-google',
      author_kind: 1,
      hostname: 'shared:agentrun-google',
    },
  ])
  expect(open(personal, '')).toEqual(original)
})

it('removes expired and deleted rows and reflects local edits on the next search', () => {
  open(
    personal,
    `INSERT INTO history (id, timestamp, command, duration, exit) VALUES
    ('a',1,'first',1,0), ('b',2,'second',1,0)`,
  )
  indexHistory(target, personal, [remote])
  expect(open(target, '')).toHaveLength(3)
  open(personal, "UPDATE history SET deleted_at=5 WHERE id='a'; UPDATE history SET command='edited' WHERE id='b'")
  indexHistory(target, personal, [])
  expect(open(target, '')).toMatchObject([{ command: 'edited' }])
})

it('refuses aliases of the personal database before writing', () => {
  const hard = join(dir, 'hard')
  const sym = join(dir, 'sym')
  linkSync(personal, hard)
  symlinkSync(personal, sym)
  for (const file of [personal, hard, sym]) {
    expect(() => indexHistory(file, personal, [remote])).toThrow('separate database')
  }
  expect(open(personal, '')).toHaveLength(0)
})
