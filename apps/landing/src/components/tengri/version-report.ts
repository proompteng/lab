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
  const workspaceDiffers = !incomplete && tab === 'match' && controller === 'match' && guest === 'different'
  const title =
    controller === 'different'
      ? 'Server versions differ'
      : tab === 'different'
        ? 'This tab needs a refresh'
        : incomplete
          ? 'Some versions are unavailable'
          : guest === 'different'
            ? 'New workspaces use a different version'
            : 'Versions match'
  const notes = []
  if (controller === 'different' && tab === 'different') {
    notes.push('The server may be updating. Save your work and reload this tab later.')
  } else if (controller === 'different') notes.push('The server may be updating. Check again later.')
  else if (tab === 'different') notes.push('Save your work first.')
  if (!check.guestReady) notes.push('Couldn’t verify the running workspace.')
  return {
    title,
    notes,
    tab,
    controller,
    guest,
    workspaceDiffers,
    match: !incomplete && tab === 'match' && controller === 'match' && guest === 'match',
  } as const
}

export function workWarnings(check: VersionCheck, work: LocalWork) {
  const warnings = []
  if (work.chatActive || check.activeRunPin) warnings.push('A task is running.')
  if (work.operationActive) warnings.push('The workspace is busy.')
  if (work.dirtyEditor) warnings.push('Unsaved file changes.')
  if (work.pageDraft) warnings.push('Unsaved Markdown page.')
  if (work.chatDraft) warnings.push('Unsent chat draft.')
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
  ].join('\n')
}

export function versionDraft(check: VersionCheck, work: LocalWork) {
  return [
    'Check these Tengri versions. What changed, and do I need to do anything? Leave my workspace running and my work intact.',
    '',
    versionReport(check, work),
  ].join('\n')
}
