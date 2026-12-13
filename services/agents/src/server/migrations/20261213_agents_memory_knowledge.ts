import { sql } from 'kysely'

import type { Db } from '../db'

export const up = async (db: Db) => {
  // A note revision is an immutable projection identity. Access timestamps do
  // not invalidate knowledge; source, scope and retirement changes always do.
  await sql`
    ALTER TABLE memories.entries ADD COLUMN knowledge_revision bigint NOT NULL DEFAULT 1;
  `.execute(db)
  await sql`
    CREATE TABLE memories.knowledge_events (
      id bigserial PRIMARY KEY,
      note_id uuid NOT NULL REFERENCES memories.entries(id),
      revision bigint NOT NULL,
      operation_id uuid NOT NULL DEFAULT gen_random_uuid(),
      snapshot jsonb NOT NULL,
      checksum text NOT NULL,
      completed_at timestamptz,
      attempts integer NOT NULL DEFAULT 0,
      next_attempt_at timestamptz NOT NULL DEFAULT now(),
      lease_token uuid,
      lease_until timestamptz,
      last_error text,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (note_id, revision),
      UNIQUE (operation_id)
    );
  `.execute(db)
  await sql`
    CREATE INDEX knowledge_events_pending ON memories.knowledge_events(next_attempt_at, id)
      WHERE completed_at IS NULL;
  `.execute(db)
  await sql`
    CREATE TABLE memories.knowledge_pages (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      repository text NOT NULL,
      name text NOT NULL,
      query text NOT NULL,
      body text,
      evidence jsonb NOT NULL DEFAULT '[]',
      refreshed_at timestamptz,
      refresh_after timestamptz NOT NULL DEFAULT now(),
      lease_until timestamptz,
      lease_token uuid,
      last_error text,
      UNIQUE (repository, name)
    );
  `.execute(db)
  await sql`
    CREATE FUNCTION memories.version_knowledge_note() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF ROW(NEW.task_name, NEW.content, NEW.summary, NEW.tags, NEW.metadata, NEW.created_at,
             NEW.retired_at, NEW.retirement_reason, NEW.replacement_id)
         IS DISTINCT FROM
         ROW(OLD.task_name, OLD.content, OLD.summary, OLD.tags, OLD.metadata, OLD.created_at,
             OLD.retired_at, OLD.retirement_reason, OLD.replacement_id) THEN
        NEW.knowledge_revision := OLD.knowledge_revision + 1;
      ELSE
        NEW.knowledge_revision := OLD.knowledge_revision;
      END IF;
      RETURN NEW;
    END $$;
  `.execute(db)
  await sql`
    CREATE FUNCTION memories.enqueue_knowledge_note() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE source jsonb;
    BEGIN
      source := jsonb_build_object('id', NEW.id, 'namespace', NEW.task_name,
        'content', NEW.content, 'summary', NEW.summary, 'tags', NEW.tags, 'metadata', NEW.metadata,
        'createdAt', NEW.created_at, 'retiredAt', NEW.retired_at,
        'retirementReason', NEW.retirement_reason, 'replacementId', NEW.replacement_id);
      INSERT INTO memories.knowledge_events(note_id, revision, snapshot, checksum)
      VALUES (NEW.id, NEW.knowledge_revision, source, encode(digest(source::text, 'sha256'), 'hex'))
      ON CONFLICT (note_id, revision) DO NOTHING;
      RETURN NEW;
    END $$;
  `.execute(db)
  await sql`
    CREATE TRIGGER version_knowledge_note BEFORE UPDATE ON memories.entries
      FOR EACH ROW EXECUTE FUNCTION memories.version_knowledge_note();
  `.execute(db)
  await sql`
    CREATE TRIGGER enqueue_knowledge_note AFTER INSERT OR UPDATE ON memories.entries
      FOR EACH ROW EXECUTE FUNCTION memories.enqueue_knowledge_note();
  `.execute(db)
  await sql`
    -- Triggers and backfill are installed in the same migration transaction.
    -- The unique revision key makes concurrent saves and backfill converge.
    INSERT INTO memories.knowledge_events(note_id, revision, snapshot, checksum)
    SELECT e.id, e.knowledge_revision, s.source, encode(digest(s.source::text, 'sha256'), 'hex')
    FROM memories.entries e CROSS JOIN LATERAL (
      SELECT jsonb_build_object('id', e.id, 'namespace', e.task_name,
        'content', e.content, 'summary', e.summary, 'tags', e.tags, 'metadata', e.metadata,
        'createdAt', e.created_at, 'retiredAt', e.retired_at,
        'retirementReason', e.retirement_reason, 'replacementId', e.replacement_id) AS source
    ) s ON CONFLICT (note_id, revision) DO NOTHING;
  `.execute(db)
}
