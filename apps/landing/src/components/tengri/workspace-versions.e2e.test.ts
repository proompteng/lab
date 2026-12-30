import AxeBuilder from '@axe-core/playwright'
import { agentMessage, codexHistory, completedTurn } from './codex.fixture'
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

async function desktop(page: Page, tab = revision, existing?: Awaited<ReturnType<typeof mockTengri>>) {
  const mock = existing ?? (await mockTengri(page))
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
  await expect(settings.getByText('New workspaces use a different version')).toBeVisible()
  expect(reads).toEqual([{ action: 'workspace-versions', agentId: readyAgent.id, workspaceUid: readyAgent.uid }])
  await expect(settings.getByText('Before restarting')).toHaveCount(0)
  await expect(settings.getByText(/A task is running/)).toBeVisible()
  await expect(settings.getByText(/Unsent chat draft/)).toBeVisible()
  const violations = await new AxeBuilder({ page })
    .include('[aria-label="Workspace versions"]')
    .withTags(['wcag2a', 'wcag2aa'])
    .analyze()
  expect(violations.violations).toEqual([])
  await exactButton(settings, 'Draft in chat').click()
  await expect(settings).toBeHidden()
  await expect(draft).toBeFocused()
  const text = await draft.inputValue()
  expect(text).toMatch(/^Keep this thought\nCheck these Tengri versions/)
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
  await expect(settings.getByText(/server may be updating/)).toBeVisible()
  await expect(settings.getByText(/reload this tab/)).toBeVisible()
  await exactButton(settings, 'Check again').click()
  await expect(settings.getByText(/Couldn’t check versions/)).toBeVisible()
  await expect(settings).not.toContainText('private details')
  await expect(settings.getByRole('table')).toHaveCount(0)
  await expect(exactButton(settings, 'Draft in chat')).toHaveCount(0)
  await exactButton(settings, 'Retry').click()
  await expect(settings.getByText('Assigned version', { exact: true })).toBeVisible()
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
    const recheck = exactButton(settings, 'Check again')
    await expect(recheck).toBeDisabled()
    await recheck.evaluate((button: HTMLButtonElement) => button.click())
    expect(count).toBe(1)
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

test.describe('compact version details', () => {
  test.use({ locale: 'ar-EG', viewport: { width: 320, height: 708 } })
  test('keeps the time readable and actions reachable with missing build IDs', async ({ page }) => {
    const { settings, draft } = await desktop(page)
    await routeTengriAction(page, 'workspace-versions', (_, route) =>
      replyWithResult(route, {
        desktopRevision: null,
        controllerRevision: null,
        assignedGuestSha256: null,
        defaultGuestSha256: null,
        guestReady: null,
        activeRunPin: null,
      }),
    )
    await draft.press('Control+,')
    await exactButton(settings, 'Versions').click()
    await expect(settings.getByText('Some versions are unavailable')).toBeVisible()
    await expect(settings.locator('time')).toHaveText(/[0-9]{1,2}:[0-9]{2}/)
    await expect(settings.getByRole('cell', { name: 'Unknown' })).toHaveCount(5)
    await expect(settings.getByText('Verified')).toHaveCount(0)
    const panel = settings.getByRole('region', { name: 'Workspace versions' })
    expect(await panel.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0)
    await exactButton(settings, 'Draft in chat').click()
    await expect(draft).toHaveValue(/Assigned guest  unknown/)
  })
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
  await expect(settings.getByText('Unsaved Markdown page.')).toBeVisible()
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

test('checks a saved chat only after a new session restores it on the planned guest and home', async ({ page }) => {
  const original = agentMessage('message-from-before', 'A private conversation')
  const later = agentMessage('different-message', 'A later conversation item')
  const history = (...items: ReturnType<typeof agentMessage>[]) => codexHistory([completedTurn('turn-original', items)])
  const options = {
    savedThread: 'original-chat',
    resumeThreadRawJson: history(original),
    preserveDraftStorageOnReload: true,
  }
  const mock = await mockTengri(page, options)
  const check = {
    ...release,
    assignedGuestSha256: 'd'.repeat(64),
    homeBindingSha256: 'e'.repeat(64),
    runtimeEpoch: readyAgent.runtimeEpoch,
    activeRunPin: true,
  }
  await routeTengriAction(page, 'workspace-versions', async (_action, route) => replyWithResult(route, check))
  async function open() {
    const { win, settings } = await desktop(page, revision, mock)
    await exactButton(win, 'Tengri settings').click()
    await exactButton(settings, 'Versions').click()
    await expect(settings.getByRole('table')).toBeVisible()
    return settings
  }
  const settings = await open()
  const save = exactButton(settings, 'Save check')
  const refresh = exactButton(settings, 'Check again')
  const passed = settings.getByText('Verified', { exact: false })
  await settings.getByText('Chat recovery', { exact: true }).click()
  await expect(save).toBeDisabled()
  check.activeRunPin = false
  await refresh.click()
  await settings.getByText('Chat recovery', { exact: true }).click()
  await save.click()
  await expect(settings.getByText(/Waiting for the workspace update/)).toBeVisible()
  const read = () =>
    page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith('tengri-recovery-v1:')))
  const stored = await read()
  expect(stored).toHaveLength(1)
  for (const value of [original.id, original.text, options.savedThread, readyAgent.runtimeEpoch])
    expect(stored[0][1]).not.toContain(value)
  // A new image on an unchanged session, and a tab with pre-update history,
  // cannot stand in for a fresh chat read after a cold boot.
  check.assignedGuestSha256 = digest
  await refresh.click()
  await expect(settings.getByText(/Save your work and reload this tab/)).toBeVisible()
  check.runtimeEpoch = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  await refresh.click()
  await expect(settings.getByText(/Reopen the saved chat/)).toBeVisible()
  await expect(passed).toHaveCount(0)
  mock.setAgent({ ...readyAgent, runtimeEpoch: check.runtimeEpoch })
  // Waking the same retained guest can also change the runtime epoch.
  check.assignedGuestSha256 = 'd'.repeat(64)
  await open()
  await expect(settings.getByText(/Waiting for the workspace update/)).toBeVisible()
  await expect(passed).toHaveCount(0)
  check.assignedGuestSha256 = digest
  options.resumeThreadRawJson = history(later)
  await open()
  await expect(settings.getByText(/Reopen the saved chat/)).toBeVisible()
  await expect(passed).toHaveCount(0)
  options.resumeThreadRawJson = history(original, later)
  check.homeBindingSha256 = 'f'.repeat(64)
  await open()
  await expect(settings.getByText(/Storage changed/)).toBeVisible()
  await expect(settings.getByText(/Pause work and contact your administrator/)).toBeVisible()
  await expect(passed).toHaveCount(0)
  check.homeBindingSha256 = ''
  await refresh.click()
  await expect(settings.getByText(/Waiting for workspace and storage details/)).toBeVisible()
  await expect(passed).toHaveCount(0)
  check.homeBindingSha256 = 'e'.repeat(64)
  check.defaultGuestSha256 = 'c'.repeat(64)
  await refresh.click()
  await expect(settings.getByText(/planned update changed/)).toBeVisible()
  check.defaultGuestSha256 = digest
  await refresh.click()
  await expect(passed).toBeVisible()
  await exactButton(settings, 'Clear check').click()
  await expect(passed).toHaveCount(0)
  expect(await read()).toHaveLength(0)
  expect(mock.calls('sleep-agent')).toHaveLength(0)
  expect(mock.calls('resume-agent')).toHaveLength(0)
  expect(mock.calls('send-turn')).toHaveLength(0)
})

test('unavailable storage and an empty chat cannot produce a recovery record', async ({ page }) => {
  const { win, settings } = await desktop(page)
  await routeTengriAction(page, 'workspace-versions', async (_action, route) =>
    replyWithResult(route, {
      ...release,
      assignedGuestSha256: 'c'.repeat(64),
      homeBindingSha256: 'd'.repeat(64),
      runtimeEpoch: readyAgent.runtimeEpoch,
    }),
  )
  await exactButton(win, 'Tengri settings').click()
  await exactButton(settings, 'Versions').click()
  await expect(settings.getByText('New workspaces use a different version')).toBeVisible()
  await expect(settings.getByText('Before restarting')).toHaveCount(0)
  await expect(settings.getByText(/Compare this workspace|Reports include build IDs|Sleep and wake/)).toHaveCount(0)
  await expect(settings.getByText('Open a saved chat first.')).toBeHidden()
  const disclosure = settings.getByText('Chat recovery', { exact: true })
  await disclosure.focus()
  await page.keyboard.press('Enter')
  await expect(exactButton(settings, 'Save check')).toBeDisabled()
  await expect(settings.getByText(/Open a saved chat first/)).toBeVisible()
  await page.evaluate(() => {
    Object.defineProperty(window, 'localStorage', {
      get() {
        throw new DOMException('Storage denied', 'SecurityError')
      },
    })
  })
  await exactButton(settings, 'Check again').click()
  await expect(settings.getByText(/Browser storage is unavailable/)).toBeVisible()
  await expect(exactButton(settings, 'Save check')).toHaveCount(0)
})
