import type { WorkspaceVersions } from '@/lib/tengri/workspace-versions'

export type LocalWork = {
  chatActive: boolean
  chatDraft: boolean
  dirtyEditor: boolean
  pageDraft: boolean | undefined
  operationActive: boolean
}

export type VersionCheck = WorkspaceVersions & {
  tabRevision: string | null
  checkedAt: string
  sample: boolean
}

function compareVersion(current: string | null, reference: string | null): 'unknown' | 'match' | 'different' {
  if (!current || !reference) return 'unknown'
  return current === reference ? 'match' : 'different'
}

export function versionSummary(check: VersionCheck) {
  const tab = compareVersion(check.tabRevision, check.desktopRevision)
  const controller = compareVersion(check.controllerRevision, check.desktopRevision)
  const guest = compareVersion(check.assignedGuestSha256, check.defaultGuestSha256)
  const incomplete = !check.guestReady || [tab, controller, guest].includes('unknown')
  const title =
    controller === 'different'
      ? 'Server builds differ'
      : tab === 'different'
        ? 'This tab uses a different build'
        : guest === 'different'
          ? 'Guest image differs'
          : incomplete
            ? 'Some versions are unconfirmed'
            : 'Versions match'
  const notes = []
  if (controller === 'different')
    notes.push('The server and controller differ. A rollout may be in progress. Check again later.')
  if (tab === 'different') notes.push('Save your work, then reload this tab to load the served desktop.')
  if (guest === 'different')
    notes.push(
      'Sleep and wake keep the same guest. An operator can switch images during a planned restart and retain your files and chats.',
    )
  if (incomplete) {
    if (check.guestReady === false) notes.push('The controller has not confirmed a running guest.')
    if (check.guestReady === null || [tab, controller, guest].includes('unknown'))
      notes.push('Some build details are unavailable. Check again before drawing conclusions.')
  }
  return { title, notes, tab, controller, guest, match: !incomplete && notes.length === 0 } as const
}

export function workWarnings(check: VersionCheck, work: LocalWork) {
  const warnings = []
  if (work.chatActive || check.activeRunPin) warnings.push('Wait for active work to finish.')
  if (work.operationActive) warnings.push('A workspace operation is in progress.')
  if (work.dirtyEditor) warnings.push('Save your editor changes.')
  if (work.pageDraft) warnings.push('Save your Markdown page.')
  if (work.chatDraft) warnings.push('Keep a copy of your unsent chat draft.')
  return warnings
}

export function versionReport(check: VersionCheck, work: LocalWork) {
  const warnings = workWarnings(check, work)
  const digest = (value: string | null) => (value ? 'sha256:' + value : 'unknown')
  return [
    (check.sample ? 'Tengri local example' : 'Tengri version check') + ' · ' + check.checkedAt,
    'Desktop in this tab  ' + (check.tabRevision || 'unknown'),
    'Served desktop  ' + (check.desktopRevision || 'unknown'),
    'Controller  ' + (check.controllerRevision || 'unknown'),
    'Assigned guest  ' + digest(check.assignedGuestSha256),
    'Default guest  ' + digest(check.defaultGuestSha256),
    'Running image confirmed by controller  ' + (check.guestReady ? 'yes' : 'unconfirmed'),
    ...warnings,
    'Check other sessions and unsaved work before any interruption.',
  ].join('\n')
}

export function versionDraft(check: VersionCheck, work: LocalWork) {
  return [
    'Investigate this Tengri version check. Verify the intended release against these identifiers, explain any differences and recommend the smallest safe next step. Keep the workspace running and preserve its home, chats and drafts.',
    '',
    versionReport(check, work),
  ].join('\n')
}
