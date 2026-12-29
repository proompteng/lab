import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'
import {
  composerInput,
  desktopWindow,
  exactButton,
  mockTengri,
  readyAgent,
  replyWithError,
  replyWithResult,
  requestGate,
  routeTengriAction,
  user,
} from './tengri-desktop.fixture'

const revision = 'a'.repeat(40)
const digest = 'b'.repeat(64)
const release = {
  desktopRevision: revision,
  controllerRevision: revision,
  assignedGuestSha256: digest,
  defaultGuestSha256: digest,
  guestReady: true,
  activeRunPin: false,
}

async function desktop(page: Page, tab = revision) {
  const mock = await mockTengri(page)
  await page.goto('/')
  const win = desktopWindow(page, 'Tengri')
  const draft = composerInput(win)
  await expect(draft).toBeEditable()
  await page.evaluate((value) => {
    document.querySelector('meta[name="tengri-desktop-revision"]')?.remove()
    const meta = document.createElement('meta')
    meta.name = 'tengri-desktop-revision'
    meta.content = value
    document.head.appendChild(meta)
  }, tab)
  const settings = win.getByRole('dialog', { name: 'Tengri settings' })
  return { win, draft, settings, mock }
}

test('checks the assigned guest on demand and drafts a redacted report without sending or restarting', async ({
  page,
}) => {
  const { win, draft, settings, mock } = await desktop(page)
  const image = 'c'.repeat(64)
  const reads: unknown[] = []
  await routeTengriAction(page, 'workspace-versions', async (action, route) => {
    reads.push(action)
    await replyWithResult(route, {
      ...release,
      assignedGuestSha256: image,
      activeRunPin: true,
      nodeName: 'private host',
    })
  })
  await draft.fill('Keep this thought')
  await exactButton(win, 'Tengri settings').click()
  await expect(settings).toBeVisible()
  expect(reads).toHaveLength(0)
  await exactButton(settings, 'Versions').click()
  await expect(settings.getByText('Guest image differs')).toBeVisible()
  expect(reads).toEqual([{ action: 'workspace-versions', agentId: readyAgent.id, workspaceUid: readyAgent.uid }])
  await expect(settings.getByText(/Wait for active work/)).toBeVisible()
  await expect(settings.getByText(/unsent chat draft/)).toBeVisible()
  const violations = await new AxeBuilder({ page })
    .include('[aria-label="Workspace versions"]')
    .withTags(['wcag2a', 'wcag2aa'])
    .analyze()
  expect(violations.violations).toEqual([])
  await exactButton(settings, 'Draft in chat').click()
  await expect(settings).toBeHidden()
  await expect(draft).toBeFocused()
  const text = await draft.inputValue()
  expect(text).toMatch(/^Keep this thought\nInvestigate/)
  expect(text).toContain(revision)
  expect(text).toContain(image)
  expect(text).toContain(digest)
  for (const value of [user.email, user.id, readyAgent.uid, readyAgent.id, 'private host'])
    expect(text).not.toContain(value)
  expect(mock.calls('send-turn', 'sleep-agent', 'resume-agent', 'create-thread', 'delete-agent')).toHaveLength(0)
})

test('rechecks the release after a rollout and removes stale results after a failed read', async ({ page }) => {
  const { settings, draft } = await desktop(page)
  let count = 0
  await routeTengriAction(page, 'workspace-versions', async (_, route) => {
    count++
    if (count === 1) return replyWithResult(route, { ...release, desktopRevision: 'c'.repeat(40) })
    if (count === 2) return replyWithError(route, 503, 'private details')
    if (count === 3) return replyWithResult(route, { ...release, guestReady: false })
    return replyWithResult(route, release)
  })
  await draft.press('Control+,')
  const search = settings.getByRole('searchbox')
  await search.fill('controller')
  await search.press('Enter')
  await expect(settings.getByText(/server and controller differ/)).toBeVisible()
  await expect(settings.getByText(/reload this tab/)).toBeVisible()
  await exactButton(settings, 'Check again').click()
  await expect(settings.getByText(/Couldn’t read workspace versions/)).toBeVisible()
  await expect(settings).not.toContainText('private details')
  await expect(settings.getByRole('table')).toHaveCount(0)
  await expect(exactButton(settings, 'Draft in chat')).toHaveCount(0)
  await exactButton(settings, 'Retry').click()
  await expect(settings.getByText('Assigned guest', { exact: true })).toBeVisible()
  await expect(settings.getByText('Versions match')).toHaveCount(0)
  await exactButton(settings, 'Check again').click()
  await expect(settings.getByText('Versions match')).toBeVisible()
  expect(count).toBe(4)
})

test('bounds stalled reads and cancels an in-flight version check on close', async ({ page }) => {
  await page.clock.install()
  const { settings, draft } = await desktop(page)
  const first = requestGate()
  const second = requestGate()
  let count = 0
  await routeTengriAction(page, 'workspace-versions', async (_, route) => {
    count++
    await (count === 1 ? first : second).hold()
    await replyWithResult(route, release)
  })
  const cancelled = () =>
    page.waitForEvent('requestfailed', {
      predicate: (request) => request.method() === 'POST' && request.postDataJSON()?.action === 'workspace-versions',
    })
  try {
    await draft.press('Control+,')
    await exactButton(settings, 'Versions').click()
    await first.started
    const timeout = cancelled()
    await page.clock.fastForward(8500)
    await expect(settings.getByText(/version check timed out/)).toBeVisible()
    await timeout
    await exactButton(settings, 'Retry').click()
    await second.started
    const closed = cancelled()
    await exactButton(settings, 'Back to app').click()
    await closed
    await expect(draft).toBeEditable()
  } finally {
    first.release()
    second.release()
  }
})

test('compact settings expose all sections and a selectable report if clipboard access fails', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 })
  await page.addInitScript(() => {
    sessionStorage.setItem('tengri:page-draft:microvm-ada', JSON.stringify({ title: 'test', content: 'private note' }))
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
  })
  const { settings, draft } = await desktop(page)
  await routeTengriAction(page, 'workspace-versions', (_, route) => replyWithResult(route, release))
  await draft.press('Control+,')
  const versions = exactButton(settings, 'Versions')
  await expect(versions).toBeInViewport({ ratio: 1 })
  await versions.click()
  await expect(settings.getByText('Save your Markdown page.')).toBeVisible()
  const table = settings.getByRole('table')
  expect(await table.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
  await exactButton(settings, 'Copy report').click()
  const report = settings.getByRole('textbox', { name: 'Version report' })
  await expect(report).toBeVisible()
  const value = await report.inputValue()
  expect(value).toContain(digest)
  expect(value).not.toContain('private note')
  await exactButton(settings, 'Back to app').click()
  await expect(draft).toBeEditable()
})

test('a partial version response cannot hang the panel or replace a successful retry', async ({ page }) => {
  await page.clock.install()
  const { settings, draft } = await desktop(page)
  await routeTengriAction(page, 'workspace-versions', (_, route) => replyWithResult(route, release))
  await page.evaluate(() => {
    const original = window.fetch
    window.fetch = new Proxy(original, {
      async apply(target, receiver, args: [RequestInfo | URL, RequestInit?]) {
        const [, init] = args
        if (typeof init?.body !== 'string' || !init.body.includes('"workspace-versions"'))
          return Reflect.apply(target, receiver, args)
        // Mirror fetch when development Strict Mode has already cleaned up the first effect.
        init.signal?.throwIfAborted()
        window.fetch = original
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"result":'))
              document.body.dataset.partial = 'started'
              init.signal?.addEventListener(
                'abort',
                () => {
                  document.body.dataset.partial = 'aborted'
                  controller.error(init.signal?.reason)
                },
                { once: true },
              )
            },
          }),
        )
      },
    })
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          document.body.dataset.report = text
        },
      },
    })
  })
  await draft.press('Control+,')
  await exactButton(settings, 'Versions').click()
  await expect(page.locator('body')).toHaveAttribute('data-partial', 'started')
  await page.clock.fastForward(8500)
  await expect(page.locator('body')).toHaveAttribute('data-partial', 'aborted')
  await expect(settings.getByText(/version check timed out/)).toBeVisible()
  await exactButton(settings, 'Retry').click()
  await expect(settings.getByText('Versions match')).toBeVisible()
  await exactButton(settings, 'Copy report').click()
  await expect(exactButton(settings, 'Copied')).toBeVisible()
  expect(await page.locator('body').getAttribute('data-report')).toContain('sha256:' + digest)
  await page.clock.fastForward(9000)
  await expect(settings.getByText('Versions match')).toBeVisible()
})
