import { type SelectQueryBuilder, sql } from 'kysely'
import type { z } from 'zod'

import type { AgentsDatabase, Db } from '../server/db'
import { boardPost, SwarmError, type BoardPost, type SwarmKey, type boardRead } from './schema'
import { mentionsOf, redactBoardText, rosterSchema, type Roster } from './state'

export const SWARM_CHANNEL = 'agents_swarm_changed'
type Posts = SelectQueryBuilder<
  AgentsDatabase,
  'agent_swarm_posts',
  { seq: string; sender: string; mentions: string[]; text: string; kind: string; created_at: Date | string }
>
const toPost = (row: Awaited<ReturnType<Posts['executeTakeFirstOrThrow']>>): BoardPost =>
  boardPost.parse({ ...row, createdAt: new Date(row.created_at).toISOString() })
type BoardRead = z.output<typeof boardRead>

export const createSwarmStore = (db: Db) => {
  const posts = (uid: string, executor: Db) =>
    executor.selectFrom('agent_swarm_posts').selectAll().where('swarm_uid', '=', uid)
  const load = (query: Posts) => query.execute().then((rows) => rows.map(toPost))
  const read = (uid: string, input: BoardRead, executor = db) => {
    const query = posts(uid, executor)
    if (input.seqs) return load(query.where('seq', 'in', [...new Set(input.seqs)]).orderBy('seq'))
    const limit = input.limit ?? 20
    if (input.since !== undefined) return load(query.where('seq', '>', input.since).orderBy('seq').limit(limit))
    return load(query.orderBy('seq', 'desc').limit(limit)).then((rows) => rows.reverse())
  }

  const board = (key: SwarmKey, executor = db) =>
    executor
      .selectFrom('agent_swarm_boards')
      .selectAll()
      .where('uid', '=', key.uid)
      .where('namespace', '=', key.namespace)
      .where('name', '=', key.name)

  const state = (row: Awaited<ReturnType<ReturnType<typeof board>['executeTakeFirstOrThrow']>>) => ({
    head: row.head,
    title: row.title,
    roster: rosterSchema.parse(row.roster),
  })

  return {
    ready: async () => {
      await db.selectFrom('agent_swarm_boards').select('uid').limit(1).execute()
    },
    read,
    snapshot: async (key: SwarmKey) => {
      const row = await board(key).executeTakeFirst()
      if (!row) throw new SwarmError(503, 'Swarm is initializing')
      return state(row)
    },
    lock: async <T>(key: SwarmKey, task: (tx: BoardTransaction) => Promise<T>, initialTitle?: string) =>
      db.transaction().execute(async (trx) => {
        if (initialTitle !== undefined) {
          await trx
            .insertInto('agent_swarm_boards')
            .values({
              uid: key.uid,
              namespace: key.namespace,
              name: key.name,
              title: redactBoardText(initialTitle),
              roster: { members: [] },
            })
            .onConflict((oc) => oc.column('uid').doNothing())
            .execute()
        }
        const row = await board(key, trx).forUpdate().executeTakeFirst()
        if (!row) throw new SwarmError(503, 'Swarm is initializing')
        const value = state(row)
        const before = JSON.stringify(value.roster)
        let notify = false
        const tx: BoardTransaction = {
          value,
          read: (input) => read(key.uid, input, trx),
          append: async (sender, kind, content) => {
            const text = redactBoardText(content)
            const seq = (BigInt(value.head) + 1n).toString()
            const post = toPost(
              await trx
                .insertInto('agent_swarm_posts')
                .values({
                  swarm_uid: key.uid,
                  seq,
                  sender,
                  kind,
                  mentions: mentionsOf(text),
                  text,
                })
                .returningAll()
                .executeTakeFirstOrThrow(),
            )
            value.head = seq
            notify = true
            return post
          },
          notify: () => {
            notify = true
          },
          sinceOnMatch: async (member, since, mentionsOnly) => {
            const after = trx
              .selectFrom('agent_swarm_posts')
              .selectAll()
              .where('swarm_uid', '=', key.uid)
              .where('seq', '>', since)
            const match = after.select('seq')
            const found = await (
              mentionsOnly ? match.where(sql<boolean>`mentions && ARRAY[${member}, 'all']::text[]`) : match
            )
              .limit(1)
              .executeTakeFirst()
            return found ? load(after.orderBy('seq')) : null
          },
        }
        const result = await task(tx)
        if (value.head !== row.head || value.title !== row.title || JSON.stringify(value.roster) !== before) {
          await trx
            .updateTable('agent_swarm_boards')
            .set({ head: value.head, title: value.title, roster: value.roster })
            .where('uid', '=', key.uid)
            .execute()
        }
        if (notify) await sql`SELECT pg_notify(${SWARM_CHANNEL}, ${key.uid})`.execute(trx)
        return result
      }),
  }
}

type BoardTransaction = {
  value: { title: string; head: string; roster: Roster }
  read: (input: BoardRead) => Promise<BoardPost[]>
  append: (sender: string, kind: BoardPost['kind'], text: string) => Promise<BoardPost>
  notify: () => void
  sinceOnMatch: (member: string, since: string, mentionsOnly: boolean) => Promise<BoardPost[] | null>
}

export type { BoardTransaction }
export type SwarmStore = ReturnType<typeof createSwarmStore>
