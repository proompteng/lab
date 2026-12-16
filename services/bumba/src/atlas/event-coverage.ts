import type { SQL } from 'bun'

import { runCommandIsolated } from '../command-runner'
import { ATLAS_PUBLICATION_VERSION, buildAtlasReconciliationWorkflowId } from './reconciliation'

type CoverageInput = {
  eventId: string
  repository: string
  repoRoot: string
  ref: string
  commit: string
}

// A current-tree reconciliation also covers older main pushes in its ancestry.
// Record that fact without repeatedly taking the same validated corpus offline.
export const coverGithubEventFromPublishedSnapshot = async (db: SQL, input: CoverageInput): Promise<string | null> => {
  if (input.ref !== 'main' || !/^[0-9a-f]{40}$/i.test(input.commit)) return null
  const rows = (await db`
    SELECT metadata FROM atlas.repositories
    WHERE name = ${input.repository} AND default_ref = 'main';
  `) as Array<{ metadata: Record<string, unknown> }>
  const metadata = rows[0]?.metadata
  const indexedCommit = metadata?.indexedCommit
  if (
    metadata?.indexStatus !== 'ready' ||
    metadata.publicationVersion !== ATLAS_PUBLICATION_VERSION ||
    typeof indexedCommit !== 'string' ||
    !/^[0-9a-f]{40}$/i.test(indexedCommit)
  ) {
    return null
  }

  const git = (args: string[]) =>
    runCommandIsolated(['git', '-C', input.repoRoot, ...args], input.repoRoot, 30_000, { GIT_TERMINAL_PROMPT: '0' })
  const ancestryArgs = ['merge-base', '--is-ancestor', input.commit, indexedCommit]
  let ancestry = await git(ancestryArgs)
  if (ancestry.exitCode !== 0) {
    const shallow = await git(['rev-parse', '--is-shallow-repository'])
    if (shallow.exitCode === 0 && shallow.stdout.trim() === 'true') {
      // Reconciliation fetches a shallow current tree. Extend its commit graph
      // once, within a bounded fetch, before deciding whether an older event is
      // covered. Failure to prove ancestry still requires normal reconciliation.
      const fetched = await git([
        'fetch',
        '--no-auto-maintenance',
        '--no-tags',
        '--quiet',
        '--filter=blob:none',
        '--deepen=1024',
        'origin',
        indexedCommit,
      ])
      if (fetched.exitCode === 0) ancestry = await git(ancestryArgs)
    }
  }
  // Unknown objects, unrelated history, and command failures require the normal
  // reconciliation path; none of them establishes coverage.
  if (ancestry.exitCode !== 0) {
    if (ancestry.exitCode !== 1) {
      console.warn('[bumba][event-consumer] could not verify published Git ancestry', {
        repository: input.repository,
        commit: input.commit,
        indexedCommit,
        exitCode: ancestry.exitCode,
        error: ancestry.stderr.trim(),
      })
    }
    return null
  }

  const workflowId = buildAtlasReconciliationWorkflowId(input.repository)
  return db.begin(async (tx) => {
    // Recheck the exact publication after Git, and hold both rows while recording
    // coverage. A builder cannot change the snapshot between this check and insert.
    const covered = (await tx`
      SELECT e.id FROM atlas.github_events e
      JOIN atlas.repositories r ON r.name = e.repository
      WHERE e.id = ${input.eventId}::uuid
        AND e.repository = ${input.repository}
        AND e.processed_at IS NULL
        AND e.event_type = 'push'
        AND e.payload->>'ref' IN ('main', 'refs/heads/main')
        AND COALESCE(NULLIF(e.payload->>'after', ''), e.payload->'head_commit'->>'id') = ${input.commit}
        AND r.default_ref = 'main'
        AND r.metadata = ${JSON.stringify(metadata)}::text::jsonb
      FOR UPDATE OF e FOR SHARE OF r;
    `) as Array<{ id: string }>
    if (covered.length !== 1) return null

    // Use a separate statement after acquiring the event lock so any ingestion
    // that committed while we waited is visible. Preserve its outcome and work.
    const existing = await tx`SELECT id FROM atlas.ingestions WHERE event_id = ${input.eventId}::uuid LIMIT 1;`
    if (existing.length > 0) return null
    await tx`
      INSERT INTO atlas.ingestions (event_id, workflow_id, status, error, finished_at)
      VALUES (${input.eventId}::uuid, ${workflowId}, 'skipped',
        ${`Covered by validated Atlas commit ${indexedCommit}`}, now());
    `
    return indexedCommit
  })
}
