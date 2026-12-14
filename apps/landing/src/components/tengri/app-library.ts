import { appPreviewPath, appPreviewPort, type AppPreviewTarget } from '@/lib/tengri/app-preview'
import type { AppPublication, AppPublications, SavedApp } from '@/lib/tengri/types'
import { runTengriAction } from './client'

export type Project = {
  key: string
  name: string
  versions: SavedApp[]
  site?: AppPublication
}

export function displayName(name: string) {
  return /^[a-z0-9]+(?:[-_][a-z0-9]+)+$/.test(name)
    ? name
        .split(/[-_]/)
        .map((part) => part[0].toUpperCase() + part.slice(1))
        .join(' ')
    : name
}

export function buildSize(count: number, bytes: number) {
  const size =
    bytes >= 1024 * 1024 ? (bytes / 1024 / 1024).toFixed(1) + ' MB' : Math.ceil(bytes / 1024).toLocaleString() + ' KB'
  return count + (count === 1 ? ' file · ' : ' files · ') + size
}

// An app owns a build entry path, independent of its chat, launch port or public URL.
export function projects(sites: AppPublication[], records: SavedApp[]) {
  const result = new Map<string, Project>()
  for (const site of sites) {
    result.set(site.appKey, { key: site.appKey, name: displayName(site.name), site, versions: [] })
  }
  for (const record of records) {
    const key = record.build.appKey
    const project: Project = result.get(key) ?? { key, name: displayName(record.build.name), versions: [] }
    project.versions.push(record)
    result.set(key, project)
  }
  for (const project of result.values()) {
    project.versions.sort(
      (a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt) || a.registrationId.localeCompare(b.registrationId),
    )
    const newest = project.versions[0]
    if (newest) project.name = displayName(newest.build.name)
  }
  return Array.from(result.values()).sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key))
}

function validRegistration(record: SavedApp) {
  return (
    /^[a-f0-9]{64}-\d{4,5}$/.test(record.registrationId) &&
    record.registrationId.endsWith('-' + record.port) &&
    appPreviewPort(record.port)
  )
}

export function savedTarget(record: SavedApp): AppPreviewTarget | null {
  if (!validRegistration(record) || !/^[a-f0-9]{64}$/.test(record.snapshot)) return null
  const path = '/.tengri-previews/' + record.snapshot + '.html'
  return { port: record.port, path, fragment: '', registration: record.registrationId }
}

export async function loadLibrary(agentId: string, signal: AbortSignal) {
  const entries: SavedApp[] = []
  let published: AppPublication[] = []
  const seen = new Set<string>()
  let unavailable = 0
  let cursor = ''
  do {
    const page: AppPublications = await runTengriAction<AppPublications>(
      { action: 'get-app-publications', agentId, saved: { cursor } },
      signal,
    )
    published = page.published
    if (!page.saved) throw new Error('Saved builds are unavailable on this workspace.')
    for (const record of page.saved.entries) {
      if (
        !validRegistration(record) ||
        !record.build ||
        seen.has(record.registrationId) ||
        !appPreviewPath(record.path)
      ) {
        unavailable++
        continue
      }
      seen.add(record.registrationId)
      entries.push(record)
    }
    unavailable += page.saved.unavailableCount
    const next = page.saved.nextCursor
    if (next && next <= cursor) throw new Error('The app list did not finish loading. Refresh and try again.')
    cursor = next
  } while (cursor)
  return { entries, unavailable, published }
}

// Keep the publish button in the open preview in sync with changes in Settings.
const libraryChanges = new EventTarget()
export function watchApps(agentId: string, refresh: () => void) {
  libraryChanges.addEventListener(agentId, refresh)
  return () => libraryChanges.removeEventListener(agentId, refresh)
}
function invalidate(agentId: string) {
  libraryChanges.dispatchEvent(new Event(agentId))
}

export async function removeBuilds(agentId: string, versions: SavedApp[]) {
  // Unlink the exact registrations the owner reviewed. Assets and build manifests can be shared.
  if (!versions.length || !versions.every(validRegistration)) throw new Error('Invalid saved build.')
  try {
    for (const record of versions) {
      await runTengriAction({
        action: 'delete-file',
        agentId,
        path: '/workspace/.tengri-previews/' + record.registrationId + '.json',
        recursive: false,
      })
    }
  } finally {
    invalidate(agentId)
  }
}

export async function publishBuild(
  agentId: string,
  port: number,
  registrationId: string,
  revision: string,
  current?: AppPublication,
  principalId?: string,
) {
  const site = await runTengriAction<AppPublication>(
    { action: 'publish-app', agentId, port, registrationId, revision, expectedVersion: current?.version ?? '' },
    { principalId },
  )
  invalidate(agentId)
  return site
}

export async function unpublishSite(agentId: string, site: AppPublication, principalId?: string) {
  await runTengriAction(
    { action: 'unpublish-app', agentId, appKey: site.appKey, expectedVersion: site.version },
    { principalId },
  )
  invalidate(agentId)
}
