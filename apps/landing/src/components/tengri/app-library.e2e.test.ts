import { expect, test, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import {
  composerInput,
  desktopWindow,
  exactButton,
  mockTengri,
  readyAgent,
  replyWithError,
  replyWithResult,
  routeTengriAction,
  user,
} from './tengri-desktop.fixture'
import type { AppPublication, SavedApp } from '@/lib/tengri/types'

function registration(name: string, app: string, letter: string, day: number): SavedApp {
  const revision = letter.repeat(64)
  return {
    registrationId: revision + '-5173',
    path: '/',
    port: 5173,
    modifiedAt: '2026-10-0' + day + 'T09:00:00Z',
    snapshot: revision,
    build: { appKey: app.repeat(64), revision, name, sizeBytes: 47201, files: ['index.html', 'assets/main.js'] },
  }
}

const bay = registration('beacon-bay', 'a', 'c', 1)
const update = registration('beacon-bay', 'a', 'd', 4)
const cats = registration('Three Cats', 'b', 'e', 2)

function site(record: SavedApp, version = 'baab2a55-5716-4a57-8b32-10147d39393b'): AppPublication {
  const { files, ...build } = record.build
  return {
    ...build,
    url: 'https://app-00112233445566778899aabb.example.test/',
    fileCount: files.length,
    publishedAt: record.modifiedAt,
    version,
  }
}

async function setup(page: Page, initial: SavedApp[] = [cats, bay, update]) {
  await mockTengri(page, { preserveDraftStorageOnReload: true })
  let saved = [...initial].sort((a, b) => a.registrationId.localeCompare(b.registrationId))
  let live: AppPublication | null = site(bay)
  const deleted: string[] = []
  const requests: unknown[] = []
  await routeTengriAction(page, 'get-app-publications', async ({ saved: query }, route) => {
    const position = query?.cursor ? saved.findIndex((entry) => entry.registrationId === query.cursor) + 1 : 0
    await replyWithResult(route, {
      prepared: null,
      published: live ? [live] : [],
      saved: query
        ? {
            entries: saved.slice(position, position + 1),
            nextCursor: position + 1 < saved.length ? saved[position].registrationId : '',
            unavailableCount: 0,
          }
        : undefined,
    })
  })
  await routeTengriAction(page, 'publish-app', async (action, route) => {
    requests.push(action)
    live = site(update, '92ad936b-2743-48ef-b674-a9dcf8562626')
    await replyWithResult(route, live)
  })
  await routeTengriAction(page, 'unpublish-app', async (action, route) => {
    requests.push(action)
    live = null
    await replyWithResult(route, null)
  })
  await routeTengriAction(page, 'delete-file', async (action, route) => {
    expect(action.recursive).toBe(false)
    deleted.push(action.path)
    saved = saved.filter((item) => '/workspace/.tengri-previews/' + item.registrationId + '.json' !== action.path)
    await replyWithResult(route, null)
  })
  await page.goto('/')
  const app = desktopWindow(page, 'Tengri')
  await expect(composerInput(app)).toBeEditable()
  const settings = app.getByRole('dialog', { name: 'Tengri settings' })
  return { app, settings, requests, deleted }
}

test('groups paginated apps by build path, updates the selected build and deletes only reviewed registrations', async ({
  page,
}) => {
  const { app, settings, requests, deleted } = await setup(page)
  await exactButton(app, 'Apps').click()
  const bayButton = exactButton(settings, 'Manage Beacon Bay')
  const catButton = exactButton(settings, 'Manage Three Cats')
  await expect(bayButton).toHaveCount(1)
  await expect(catButton).toBeVisible()
  await exactButton(settings, 'Published').click()
  await expect(catButton).toHaveCount(0)
  await exactButton(settings, 'Saved').click()
  const filter = settings.getByRole('searchbox', { name: 'Search apps' })
  await filter.fill('Cat')
  await expect(bayButton).toHaveCount(0)
  await expect(catButton).toBeVisible()
  await filter.fill('')
  await bayButton.click()
  await expect(settings.getByRole('link', { name: 'app-00112233445566778899aabb.example.test' })).toHaveAttribute(
    'href',
    site(bay).url,
  )
  await settings.locator('summary').click()
  await expect(settings.getByText('assets/main.js')).toBeVisible()
  const versions = settings.getByLabel('Saved build', { exact: true })
  await versions.selectOption('1')
  await expect(exactButton(settings, 'Update site')).toHaveCount(0)
  await expect(exactButton(settings, 'Delete app')).toHaveCount(0)
  await versions.selectOption('0')
  await exactButton(settings, 'Update site').click()
  await exactButton(settings, 'Cancel').click()
  expect(requests).toEqual([])
  await exactButton(settings, 'Update site').click()
  await exactButton(settings, 'Confirm update').click()
  await expect(settings.getByText(/Same as public version/)).toBeVisible()
  expect(requests).toEqual([
    {
      action: 'publish-app',
      agentId: readyAgent.id,
      port: update.port,
      registrationId: update.registrationId,
      revision: update.build.revision,
      expectedVersion: site(bay).version,
    },
  ])
  await exactButton(settings, 'Unpublish').click()
  await exactButton(settings, 'Keep live').click()
  expect(requests).toHaveLength(1)
  await exactButton(settings, 'Unpublish').click()
  await exactButton(settings, 'Confirm unpublish').click()
  await expect(settings.getByText('Beacon Bay is no longer public.')).toBeVisible()
  expect(requests[1]).toMatchObject({
    action: 'unpublish-app',
    appKey: bay.build.appKey,
    expectedVersion: '92ad936b-2743-48ef-b674-a9dcf8562626',
  })
  await exactButton(settings, 'Delete app').click()
  await expect(settings.getByText(/Source files, chats/)).toBeVisible()
  await page.keyboard.press('Escape')
  expect(deleted).toEqual([])
  await exactButton(settings, 'Delete app').click()
  await exactButton(settings, 'Confirm delete').click()
  await expect(catButton).toBeVisible()
  await expect(bayButton).toHaveCount(0)
  expect(deleted).toEqual([update, bay].map((item) => '/workspace/.tengri-previews/' + item.registrationId + '.json'))
})

test('previews the selected snapshot instead of a different server that reused the port', async ({ page }) => {
  const { settings, app } = await setup(page)
  let request: unknown
  await routeTengriAction(page, 'preview-session', async (action, route) => {
    request = action
    await replyWithError(route, 503, 'Offline')
  })
  await exactButton(app, 'Apps').click()
  await exactButton(settings, 'Manage Three Cats').click()
  await exactButton(settings, 'Open preview').click()
  await expect(settings).toHaveCount(0)
  await expect
    .poll(() => request)
    .toMatchObject({ agentId: readyAgent.id, port: 5173, path: '/.tengri-previews/' + cats.snapshot + '.html' })
})

test('keeps published links available when listing builds fails and never deletes a source folder', async ({
  page,
}) => {
  const { settings, app, deleted } = await setup(page)
  await routeTengriAction(page, 'get-app-publications', async (action, route) => {
    if (action.saved) await replyWithError(route, 503, 'Offline')
    else await route.fallback()
  })
  await exactButton(app, 'Apps').click()
  await expect(settings.getByText(/Couldn’t read saved builds/)).toBeVisible()
  await exactButton(settings, 'Manage Beacon Bay').click()
  await expect(exactButton(settings, 'Unpublish')).toBeEnabled()
  await expect(exactButton(settings, 'Delete app')).toHaveCount(0)
  expect(deleted).toEqual([])
})

test('restores the draft and keyboard focus after changing product settings', async ({ page }) => {
  const { settings, app } = await setup(page)
  const draft = composerInput(app)
  await draft.fill('Draft stays')
  await exactButton(app, 'Tengri settings').click()
  await expect(settings.getByText(user.name)).toBeVisible()
  await expect(settings.getByText('pro', { exact: true })).toBeVisible()
  const search = settings.getByRole('searchbox', { name: 'Search settings' })
  await search.fill('token')
  await search.press('Enter')
  await settings.getByRole('switch', { name: 'Show context usage' }).click()
  await settings.getByRole('switch', { name: 'Send with Enter' }).click()
  await page.keyboard.press('Escape')
  await expect(exactButton(app, 'Tengri settings')).toBeFocused()
  await expect(draft).toHaveValue('Draft stays')
  await expect(app.getByRole('button', { name: /^Context window/ })).toHaveCount(0)
  await draft.press('End')
  await draft.press('Enter')
  await expect(draft).toHaveValue('Draft stays\n')
  await page.reload()
  await expect(draft).toBeEditable()
  await draft.press('Control+,')
  await expect(settings.getByRole('switch', { name: 'Send with Enter' })).not.toBeChecked()
  const result = await new AxeBuilder({ page })
    .include('[role=dialog][aria-label="Tengri settings"]')
    .withTags(['wcag2a', 'wcag2aa'])
    .analyze()
  expect(result.violations).toEqual([])
})

test('opens the app library from the compact launcher, checks local servers on request and keeps the chat separate', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 740 })
  const { settings, app } = await setup(page)
  await exactButton(app, 'Show app preview').click()
  await exactButton(app, 'More workspace actions').click()
  await exactButton(app, 'Manage apps').click()
  const checks: unknown[] = []
  await routeTengriAction(page, 'find-preview-apps', async (action, route) => {
    checks.push(action)
    await replyWithResult(route, { ports: [5173, 5174], path: '/', snapshot: '' })
  })
  await exactButton(settings, 'Manage Beacon Bay').click()
  await expect(settings.getByText(/Different from public version/)).toBeVisible()
  expect(await settings.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  await exactButton(settings, 'All apps').click()
  expect(checks).toHaveLength(0)
  await exactButton(settings, 'Running').click()
  await expect(settings.getByText('localhost:5174')).toBeVisible()
  expect(checks).toEqual([{ action: 'find-preview-apps', agentId: readyAgent.id, includeDevServers: true }])
  await exactButton(settings, 'Back to app').click()
  await expect(exactButton(app, 'More workspace actions')).toBeFocused()
})
