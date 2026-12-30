import { expect, test, type Page } from '@playwright/test'
import {
  composerInput,
  desktopWindow,
  exactButton,
  mockTengri,
  requestGate,
  routeTengriAction,
  visitDesktop,
} from './tengri-desktop.fixture'

function accountCancellation(page: Page) {
  return page.waitForEvent('requestfailed', {
    predicate: (request) => request.method() === 'POST' && request.postDataJSON()?.action === 'codex-account',
  })
}

test('a signed-out desktop can enter chat after device login @workspace-login', async ({ page }) => {
  const options = { authenticated: false, codexAuthenticated: false }
  const mock = await visitDesktop(page, options)
  await expect(page.getByRole('dialog', { name: 'Sign in to Tengri' })).toBeVisible()
  expect(mock.calls('codex-account')).toHaveLength(0)
  if (process.env.TENGRI_CHECK_RELEASE)
    await expect(page.locator('meta[name="tengri-desktop-revision"]')).toHaveAttribute(
      'content',
      process.env.TENGRI_CHECK_RELEASE,
    )
  mock.setAuthenticated(true)
  await page.reload()
  const chat = desktopWindow(page, 'Tengri')
  await exactButton(chat, 'Start device login').click()
  await expect(chat.getByText('TENG-RI01')).toBeVisible()
  options.codexAuthenticated = true
  await exactButton(chat, 'I’ve completed login').click()
  await expect(composerInput(chat)).toBeEditable()
  expect(mock.calls('codex-login')).toHaveLength(1)
})

for (const width of [390, 1440]) {
  test(`keeps the window controls in place while checking login at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 })
    const options = { holdCodexAccount: true, codexAuthenticated: false }
    const mock = await visitDesktop(page, options)
    const chat = desktopWindow(page, 'Tengri')
    const controls = chat.getByRole('group', { name: 'Window controls' })
    const position = () => controls.evaluate((element) => element.getBoundingClientRect().y)
    let initial: number
    try {
      await mock.waitForHeldCodexAccount()
      await expect(chat.getByText('Checking Codex login…')).toBeVisible()
      initial = await position()
    } finally {
      mock.releaseHeldCodexAccount()
    }
    await exactButton(chat, 'Start device login').click()
    await expect(chat.getByText('TENG-RI01')).toBeVisible()
    expect(await position()).toBe(initial)
    const draggable = await chat.evaluate((element) => {
      const { x, y, width } = element.getBoundingClientRect()
      return Boolean(document.elementFromPoint(x + width / 2, y + 20)?.closest('[data-window-drag-region]'))
    })
    expect(draggable).toBe(true)
    options.codexAuthenticated = true
    await exactButton(chat, 'I’ve completed login').click()
    await expect(composerInput(chat)).toBeEditable()
    expect(await position()).toBe(initial)
  })
}

test('a stalled Codex check stops waiting, cancels the read and lets the user retry @workspace-timeout', async ({
  page,
}) => {
  await page.clock.install()
  const mock = await visitDesktop(page, { holdCodexAccount: true })
  const chat = desktopWindow(page, 'Tengri')
  try {
    await mock.waitForHeldCodexAccount()
    const checking = chat.getByText('Checking Codex login…')
    await expect(checking).toBeVisible()
    const cancelled = accountCancellation(page)
    await page.clock.fastForward(9_500)
    await expect(chat.getByRole('alert')).toHaveText('The Codex login check timed out.')
    await cancelled
    await expect(checking).toBeHidden()
    await expect(composerInput(chat)).toHaveCount(0)
    expect(mock.calls('codex-login')).toHaveLength(0)
  } finally {
    mock.releaseHeldCodexAccount()
  }
  await exactButton(chat, 'Retry').click()
  await expect(composerInput(chat)).toBeEditable()
  expect(mock.calls('codex-account')).toHaveLength(2)
})

test('retry can replace a slow check early and restore the existing device login', async ({ page }) => {
  await page.clock.install()
  const mock = await visitDesktop(page, {
    holdCodexAccount: true,
    activeCodexLogin: true,
    codexAuthenticated: false,
  })
  const chat = desktopWindow(page, 'Tengri')
  try {
    await mock.waitForHeldCodexAccount()
    await page.clock.fastForward(2_100)
    await expect(chat.getByText('Checking Codex login…')).toBeVisible()
    const retry = exactButton(chat, 'Retry')
    await expect(retry).toBeVisible()
    const cancelled = accountCancellation(page)
    await retry.click()
    await cancelled
    await expect.poll(() => mock.calls('codex-account').length).toBe(2)
  } finally {
    mock.releaseHeldCodexAccount()
  }
  await expect(chat.getByText('TENG-RI99')).toBeVisible()
  expect(mock.calls('codex-login-status')).toHaveLength(1)
  expect(mock.calls('codex-login')).toHaveLength(0)
})

test('starting device login supersedes a pending status read and keeps its own deadline', async ({ page }) => {
  await page.clock.install()
  const mock = await mockTengri(page, { codexAuthenticated: false, activeCodexLogin: true })
  const status = requestGate()
  const login = requestGate()
  await routeTengriAction(page, 'codex-login-status', async (_, route) => {
    await status.hold()
    await route.fallback()
  })
  await routeTengriAction(page, 'codex-login', async (_, route) => {
    await login.hold()
    await route.fallback()
  })
  const chat = desktopWindow(page, 'Tengri')
  try {
    await page.goto('/')
    await status.started
    await exactButton(chat, 'Start device login').click()
    await login.started
    await page.clock.fastForward(10_000)
    await expect(chat.getByRole('alert')).toHaveCount(0)
    await expect(exactButton(chat, 'Start device login')).toBeDisabled()
  } finally {
    status.release()
    login.release()
  }
  await expect(chat.getByText('TENG-RI01')).toBeVisible()
  await expect(chat.getByText('TENG-RI99')).toHaveCount(0)
  expect(mock.calls('codex-login')).toHaveLength(1)
})
