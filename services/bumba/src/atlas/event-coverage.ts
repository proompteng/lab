import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { SQL } from 'bun'

import { runCommandIsolated } from '../command-runner'
import { runGitFetchWithPublicFallback } from '../git-fetch'
import { ATLAS_PUBLICATION_VERSION, buildAtlasReconciliationWorkflowId } from './reconciliation'

type CoverageInput = {
  eventId: string
  repository: string
  repoRoot: string
  ref: string
  commit: string
}

type AncestryCheckResult = {
  isAncestor: boolean
  exitCode: number | null
  stderr: string
}

const ANCESTRY_DEPTH = 1024
const ANCESTRY_CACHE_MAX_ENTRIES = 8
const GIT_TIMEOUT_MS = 30_000
const GIT_ENV = { GIT_TERMINAL_PROMPT: '0' } as const

// Commit ancestry of an immutable SHA is immutable, so cache bounded depth-1024
// ancestor sets per (originUrl, indexedCommit) to avoid refetching on queued bursts.
const ancestryCache = new Map<string, ReadonlySet<string>>()

const cacheAncestors = (key: string, ancestors: ReadonlySet<string>) => {
  if (ancestryCache.has(key)) ancestryCache.delete(key)
  ancestryCache.set(key, ancestors)
  while (ancestryCache.size > ANCESTRY_CACHE_MAX_ENTRIES) {
    const oldestKey = ancestryCache.keys().next().value
    if (oldestKey === undefined) break
    ancestryCache.delete(oldestKey)
  }
}

const checkShallowOriginAncestry = async (
  originUrl: string,
  commit: string,
  indexedCommit: string,
): Promise<AncestryCheckResult> => {
  const normalizedCommit = commit.toLowerCase()
  const normalizedIndexed = indexedCommit.toLowerCase()
  const cacheKey = `${originUrl}\0${normalizedIndexed}`
  const cached = ancestryCache.get(cacheKey)
  if (cached) {
    const isAncestor = cached.has(normalizedCommit)
    return { isAncestor, exitCode: isAncestor ? 0 : 1, stderr: '' }
  }

  // Fetch commit-only history into an ephemeral bare repo so input.repoRoot is
  // never converted into a promisor partial clone (which fragments .git/objects/pack).
  const tempRepo = await mkdtemp(join(tmpdir(), 'bumba-ancestry-'))
  try {
    const runTempGit = (args: string[]) =>
      runCommandIsolated(['git', '-C', tempRepo, ...args], tempRepo, GIT_TIMEOUT_MS, GIT_ENV)

    const init = await runTempGit(['init', '--bare', '--quiet'])
    if (init.exitCode !== 0) {
      return { isAncestor: false, exitCode: init.exitCode, stderr: init.stderr }
    }

    const remoteAdd = await runTempGit(['remote', 'add', 'origin', originUrl])
    if (remoteAdd.exitCode !== 0) {
      return { isAncestor: false, exitCode: remoteAdd.exitCode, stderr: remoteAdd.stderr }
    }

    const fetched = await runGitFetchWithPublicFallback(
      [
        'fetch',
        '--no-auto-maintenance',
        '--no-tags',
        '--quiet',
        '--filter=tree:0',
        `--depth=${ANCESTRY_DEPTH}`,
        'origin',
        indexedCommit,
      ],
      (args) => runTempGit(args),
    )
    if (fetched.exitCode !== 0) {
      return { isAncestor: false, exitCode: fetched.exitCode, stderr: fetched.stderr }
    }

    const revList = await runTempGit(['rev-list', indexedCommit])
    if (revList.exitCode !== 0) {
      return { isAncestor: false, exitCode: revList.exitCode, stderr: revList.stderr }
    }

    const ancestors = new Set(
      revList.stdout
        .split('\n')
        .map((line) => line.trim().toLowerCase())
        .filter((line) => /^[0-9a-f]{40}$/.test(line)),
    )
    if (ancestors.has(normalizedIndexed)) {
      cacheAncestors(cacheKey, ancestors)
    }

    const isAncestor = ancestors.has(normalizedCommit)
    return { isAncestor, exitCode: isAncestor ? 0 : 1, stderr: '' }
  } finally {
    await rm(tempRepo, { recursive: true, force: true }).catch(() => undefined)
  }
}

const isCommitAncestorOfPublishedSnapshot = async (
  repoRoot: string,
  commit: string,
  indexedCommit: string,
): Promise<AncestryCheckResult> => {
  const git = (args: string[]) =>
    runCommandIsolated(['git', '-C', repoRoot, ...args], repoRoot, GIT_TIMEOUT_MS, GIT_ENV)
  const local = await git(['merge-base', '--is-ancestor', commit, indexedCommit])
  if (local.exitCode === 0) {
    return { isAncestor: true, exitCode: 0, stderr: '' }
  }

  const shallow = await git(['rev-parse', '--is-shallow-repository'])
  if (shallow.exitCode !== 0 || shallow.stdout.trim() !== 'true') {
    return { isAncestor: false, exitCode: local.exitCode, stderr: local.stderr }
  }

  const origin = await git(['remote', 'get-url', 'origin'])
  const originUrl = origin.stdout.trim()
  if (origin.exitCode !== 0 || originUrl.length === 0) {
    return { isAncestor: false, exitCode: origin.exitCode, stderr: origin.stderr || local.stderr }
  }

  return checkShallowOriginAncestry(originUrl, commit, indexedCommit)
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

  const ancestry = await isCommitAncestorOfPublishedSnapshot(input.repoRoot, input.commit, indexedCommit)
  // Unknown objects, unrelated history, and command failures require the normal
  // reconciliation path; none of them establishes coverage.
  if (!ancestry.isAncestor) {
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

export const __test__ = {
  clearAncestryCache: () => ancestryCache.clear(),
  isCommitAncestorOfPublishedSnapshot,
}
