import { describe, expect, test } from 'bun:test'
import { readWorkspaceVersions, sourceRevision } from '@/lib/tengri/workspace-versions'
import {
  type LocalWork,
  type VersionCheck,
  versionDraft,
  versionReport,
  versionSummary,
  workWarnings,
} from './version-report'

const commit = 'a'.repeat(40)
const image = 'b'.repeat(64)
const check: VersionCheck = {
  tabRevision: commit,
  desktopRevision: commit,
  homeBindingSha256: 'f'.repeat(64),
  runtimeEpoch: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  controllerRevision: commit,
  assignedGuestSha256: image,
  defaultGuestSha256: image,
  guestReady: true,
  activeRunPin: false,
  checkedAt: '2026-01-01T02:03:04.000Z',
  sample: false,
}
const work: LocalWork = {
  dirtyEditor: false,
  pageDraft: false,
  chatDraft: false,
  chatActive: false,
  operationActive: false,
}

describe('workspace release comparison', () => {
  test('only a complete, ready observation establishes a match', () => {
    expect(versionSummary(check).match).toBe(true)
    for (const field of [
      'tabRevision',
      'desktopRevision',
      'controllerRevision',
      'assignedGuestSha256',
      'defaultGuestSha256',
    ]) {
      expect(versionSummary({ ...check, [field]: '' }).match).toBe(false)
    }
    for (const guestReady of [null, false]) {
      expect(versionSummary({ ...check, guestReady }).match).toBe(false)
    }
    const unavailable = readWorkspaceVersions('dirty', null)
    expect(unavailable.guestReady).toBeNull()
    expect(unavailable.activeRunPin).toBeNull()
    expect(versionSummary({ ...check, ...unavailable }).match).toBe(false)
  })

  test('compares complete identifiers and reports simultaneous differences', () => {
    const different = {
      ...check,
      tabRevision: commit.slice(0, -1) + '1',
      controllerRevision: commit.slice(0, -1) + '2',
      assignedGuestSha256: image.slice(0, -1) + '1',
    }
    expect(versionSummary(different)).toMatchObject({
      match: false,
      tab: 'different',
      controller: 'different',
      guest: 'different',
    })
    expect(versionSummary(different).notes).toEqual([
      'The server may be updating. Check again later.',
      'Save your work, then reload this tab.',
    ])
    expect(versionReport(different, work)).toContain(different.assignedGuestSha256)
    expect(versionReport(different, work)).toContain(image)
  })

  test('a different workspace image alone does not imply that it is older or require a restart', () => {
    const otherImage = { ...check, assignedGuestSha256: 'c'.repeat(64) }
    expect(versionSummary(otherImage)).toMatchObject({
      title: 'New workspaces use a different version',
      workspaceDiffers: true,
      match: false,
      notes: [],
    })
    expect(versionSummary({ ...otherImage, guestReady: false })).toMatchObject({
      title: 'Some versions are unavailable',
      workspaceDiffers: false,
      match: false,
    })
  })

  test('does not expose arbitrary revisions, registry paths, node names or draft text', () => {
    expect(sourceRevision(commit.toUpperCase())).toBe(commit)
    expect(sourceRevision('development')).toBeNull()
    const versions = readWorkspaceVersions('private details', {
      controllerRevision: commit + '\nprivate details',
      defaultGuestSha256: 'private.registry/guest@sha256:' + image,
      assignedGuestSha256: image,
      guestReady: false,
      activeRunPin: true,
      nodeName: 'private node',
    })
    const report = versionDraft({ ...check, ...versions }, { ...work, chatDraft: true })
    expect(report).not.toContain('private')
    expect(versionReport(check, work)).not.toContain(String(check.runtimeEpoch))
    expect(versionDraft(check, work)).not.toContain(String(check.homeBindingSha256))
    expect(report).toContain(image)
    expect(report).toContain('unknown')
    expect(report).toContain('A task is running.')
    expect(report).toContain('Unsent chat draft.')
  })

  test('combines observed work with local changes without claiming it is safe to restart', () => {
    const warnings = workWarnings(
      { ...check, activeRunPin: true },
      { chatActive: true, chatDraft: true, dirtyEditor: true, pageDraft: true, operationActive: true },
    )
    expect(warnings).toHaveLength(5)
    expect(workWarnings(check, work)).toEqual([])
    expect(versionReport({ ...check, sample: true }, work)).toContain('local example')
    expect(versionReport(check, work)).not.toContain('restart')
  })
})
