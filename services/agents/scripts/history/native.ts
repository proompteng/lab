import { statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { digest, isSummary } from '@proompteng/agent-contracts/src/command-history'
import type { Example } from '../../src/command-history/model'

// Only the disposable search database is writable. The personal database and
// encrypted record store keep the original authors, commands and sync identities.
export function indexHistory(target: string, personal: string, shared: Example[]) {
  const source = statSync(personal, { bigint: true })
  const index = statSync(target, { bigint: true })
  if (source.dev === index.dev && source.ino === index.ino) throw new Error('Atuin search needs a separate database')
  const db = new DatabaseSync(target)
  try {
    db.exec('PRAGMA busy_timeout = 1500')
    db.prepare('ATTACH DATABASE ? AS personal').run(pathToFileURL(personal).href + '?mode=ro')
    db.exec('BEGIN')
    const ids = new Set(
      db
        .prepare('SELECT id FROM personal.history ORDER BY timestamp DESC LIMIT 5000')
        .all()
        .map((row) => digest(String(row.id))),
    )
    db.exec('CREATE TEMP TABLE remote AS SELECT * FROM main.history WHERE 0')
    const insert = db.prepare(`INSERT INTO remote
      (id,timestamp,duration,exit,command,cwd,session,hostname,author)
      VALUES (?,?,?,?,?,?,?,?,?)`)
    let imported = 0
    for (const row of shared) {
      if (ids.has(row.id)) continue
      const display = isSummary(row.command)
        ? '# [summary] ' + row.source + ' ' + row.command.slice('[redacted] '.length).replaceAll(' | ', ' / ')
        : row.command
      insert.run(
        row.id.slice(0, 32),
        BigInt(Date.parse(row.at)) * 1_000_000n + BigInt(imported),
        (row.durationMs ?? 0) * 1_000_000,
        row.exit,
        display,
        row.cwd,
        row.session.slice(0, 32),
        'shared:' + row.source,
        row.source,
      )
      imported++
    }
    // Interactive Atuin 18.28 only displays the user category. Retain the real
    // author name while exposing both categories in this local search index.
    db.exec(`
      CREATE TEMP VIEW visible AS SELECT id,timestamp,duration,exit,command,cwd,session,hostname,author,intent,shell
        FROM personal.history
        WHERE deleted_at IS NULL AND exit >= 0 AND duration >= 0
        UNION ALL SELECT id,timestamp,duration,exit,command,cwd,session,hostname,author,intent,shell FROM remote;
      DELETE FROM main.history WHERE id NOT IN (SELECT id FROM visible);
      DELETE FROM main.history WHERE id IN (
        SELECT p.id FROM personal.history AS p JOIN main.history AS h ON p.id=h.id
        WHERE p.command!=h.command OR p.cwd!=h.cwd OR p.exit!=h.exit OR p.duration!=h.duration
          OR p.timestamp!=h.timestamp OR p.author IS NOT h.author OR p.intent IS NOT h.intent
          OR p.hostname!=h.hostname OR p.session!=h.session OR p.shell IS NOT h.shell
      );
      INSERT INTO main.history
        (id,timestamp,duration,exit,command,cwd,session,hostname,author,intent,shell,author_kind)
        SELECT id,timestamp,duration,exit,command,cwd,session,hostname,author,intent,shell,1
        FROM visible WHERE id NOT IN (SELECT id FROM main.history)
        ON CONFLICT(timestamp,cwd,command) DO NOTHING;
      COMMIT;
    `)
    return imported
  } finally {
    db.close()
  }
}
