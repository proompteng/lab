import { type Kysely, sql } from 'kysely'

import type { AgentsDatabase } from '../db'

export const up = async (db: Kysely<AgentsDatabase>) => {
  await sql`CREATE TABLE agent_swarm_boards (
    uid TEXT PRIMARY KEY,
    namespace TEXT NOT NULL,
    name TEXT NOT NULL,
    title TEXT NOT NULL,
    head BIGINT NOT NULL DEFAULT 0 CHECK (head >= 0),
    roster JSONB NOT NULL
  )`.execute(db)
  await sql`CREATE TABLE agent_swarm_posts (
    swarm_uid TEXT NOT NULL REFERENCES agent_swarm_boards(uid),
    seq BIGINT NOT NULL CHECK (seq > 0),
    sender TEXT NOT NULL,
    mentions TEXT[] NOT NULL,
    text TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('brief', 'message', 'status', 'handoff', 'monitor')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (swarm_uid, seq)
  )`.execute(db)
}

export const down = async (_db: Kysely<AgentsDatabase>) => {}
