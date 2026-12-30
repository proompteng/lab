import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { agentMessage, codexHistory, codexParams, completedTurn } from './codex.fixture'
import {
  afterPaint,
  composerInput,
  desktopDock,
  desktopOrigin,
  desktopWindow,
  emitCodexEvent,
  exactButton,
  mockTengri,
  previewTicket,
  readyAgent,
  replyWithError,
  replyWithResult,
  routeTengriAction,
} from './tengri-desktop.fixture'

const app = { port: 5173, path: '/demo' }
const previewItem = {
  id: 'call-1',
  type: 'mcpToolCall',
  server: 'tengri_preview',
  tool: 'show_app',
  status: 'completed',
  result: { structuredContent: app, content: [{ type: 'text', text: 'App ready for preview at localhost:5173/demo' }] },
}
const chat = {
  savedThread: 'thread-1',
  resumeThreadRawJson: codexHistory([
    completedTurn('turn-0', [
      { type: 'userMessage', id: 'user-1', content: [{ type: 'text', text: 'Build a coffee shop menu with a cart.' }] },
      agentMessage('agent-1', 'The menu is ready to try. I’m working on the cart now.'),
    ]),
  ]),
}

async function announce(page: Page, event = previewItem, sequence = 2) {
  await emitCodexEvent(page, {
    kind: 'tool-output',
    sequence,
    itemId: event.id,
    rawJson: codexParams({ threadId: 'thread-1', turnId: 'turn-1', item: event }),
  })
}

const appHtml =
  '<!doctype html><html><head><meta charset="utf-8"><title>Café</title></head><body><main><h1>Café</h1><button onclick="this.textContent=\'Added\'">Add to cart</button><a href="/cart">Cart</a></main></body></html>'

async function setup(
  page: Page,
  discovery?: (includeDevServers: boolean) => {
    ports: number[]
    snapshot?: string
    path?: string
    registrationId?: string
  },
  html: string | ((port: number) => string) = appHtml,
) {
  const mock = await mockTengri(page, chat)
  if (discovery)
    await routeTengriAction(page, 'find-preview-apps', async (action, route) => {
      await replyWithResult(route, { snapshot: '', ...discovery(action.includeDevServers) })
    })
  const id = 'a'.repeat(24)
  const origin = `https://tengri-${id}.proompteng.ai`
  const requests: Array<{ port: number; path: string; fragment: string; windowId: string; renewal: boolean }> = []
  const revoked: string[] = []
  const bridge = readFileSync(__dirname + '/../../../../../services/tengri/src/preview_bridge.js', 'utf8').replace(
    '__TENGRI_DESKTOP_ORIGIN_JSON__',
    JSON.stringify(desktopOrigin),
  )
  await routeTengriAction(page, 'preview-session', async (action, route) => {
    requests.push(action)
    await replyWithResult(route, {
      id,
      previewOrigin: origin,
      launchUrl: `https://tengri.proompteng.ai/v1/preview/open#${previewTicket(requests.length)}`,
      expiresAt: new Date(Date.now() + 30000).toISOString(),
    })
  })
  await routeTengriAction(page, 'revoke-preview-session', async (action, route) => {
    revoked.push(action.sessionId)
    await replyWithResult(route, null)
  })
  await page.route('https://tengri.proompteng.ai/v1/preview/open*', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<script>location.replace('${origin}/_tengri/preview/open'+location.search)</script>`,
    }),
  )
  await page.route(`${origin}/**`, (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === '/_tengri/preview/open') {
      const nonce = url.searchParams.get('__tengri_renew') ?? ''
      const message = {
        channel: 'tengri-preview-lease-v1',
        sessionId: id,
        nonce,
        type: 'renewed',
        leaseId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        expiresInMs: 180_000,
      }
      return route.fulfill({
        contentType: 'text/html',
        body: `<script>parent.postMessage(${JSON.stringify(message)},'${desktopOrigin}');${nonce ? '' : `location.replace(${JSON.stringify((requests.at(-1)?.path ?? '/') + (requests.at(-1)?.fragment ?? ''))})`}</script>`,
      })
    }
    return route.fulfill({
      contentType: 'text/html',
      body: (typeof html === 'string' ? html : html(requests.at(-1)!.port)).replace(
        '</head>',
        `<script>${bridge}</script></head>`,
      ),
    })
  })
  await page.goto('/')
  const window = desktopWindow(page, 'Tengri')
  await expect(composerInput(window)).toBeEnabled()
  await expect(window.getByText(/menu is ready/)).toBeVisible()
  return { window, requests, revoked, mock, frame: window.getByTitle('Live app preview').contentFrame() }
}

const publicationBuild = {
  appKey: 'a'.repeat(64),
  revision: 'b'.repeat(64),
  name: 'Beacon Bay',
  files: ['index.html', 'assets/bay.js'],
  sizeBytes: 2080,
}
const publication = {
  appKey: publicationBuild.appKey,
  revision: publicationBuild.revision,
  name: publicationBuild.name,
  fileCount: 2,
  sizeBytes: publicationBuild.sizeBytes,
  version: 'f173046e-d6dd-4427-8ee6-b32d6d5bf2b1',
  publishedAt: '2026-12-13T03:00:00Z',
  url: 'https://app-123456789012345678901234.proompteng.ai',
}

test('one owner click publishes only the selected revision and opens a copyable link @workspace-publish', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const { window, frame } = await setup(page)
  await routeTengriAction(page, 'get-app-publications', async (action, route) => {
    expect(action.preview).toEqual({ port: 5173, registrationId: 'thread-1' })
    await replyWithResult(route, { prepared: publicationBuild, published: [] })
  })
  let submitted = 0
  await routeTengriAction(page, 'publish-app', async (action, route) => {
    submitted++
    expect(action).toMatchObject({
      port: 5173,
      registrationId: 'thread-1',
      revision: publicationBuild.revision,
      expectedVersion: '',
    })
    await replyWithResult(route, publication)
  })
  await announce(page)
  await frame.getByRole('button').click()
  await exactButton(window, 'Publishing options').click()
  const dialog = page.getByRole('dialog', { name: 'Publish app' })
  await dialog.getByText(/2 files/).click()
  await expect(dialog.getByText('assets/bay.js')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  expect(submitted).toBe(0)
  await exactButton(window, 'Publish app').click()
  const live = page.getByRole('dialog', { name: 'Beacon Bay', exact: true })
  await expect(live.getByText('Live', { exact: true })).toBeVisible()
  await expect(live.getByText('Public build · 2 files · 3 KB')).toBeVisible()
  const host = live.getByRole('link')
  await expect(host).toHaveAccessibleName(new URL(publication.url).host)
  expect(
    await host.evaluate((el) => {
      const label = el.querySelector('span')
      return label && Array.from(label.children).every((node) => node.scrollWidth <= node.clientWidth)
    }),
  ).toBeTruthy()
  await expect(live.getByRole('status')).toHaveText('Your app is live.')
  expect(submitted).toBe(1)
  await expect(live.getByRole('link')).toHaveAttribute('href', publication.url)
  await live.getByRole('button', { name: 'Copy public link' }).click()
  await expect(live.getByRole('button', { name: 'Link copied' })).toBeVisible()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toEqual(publication.url)
  await live.getByRole('button', { name: 'Close publishing' }).click()
  await expect(exactButton(window, 'View published app')).toBeVisible()
  await expect(frame.getByRole('button', { name: 'Added' })).toBeVisible()
})

test('a stale update requires refresh without posting a second time on a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const { window } = await setup(page)
  let checks = 0
  await routeTengriAction(page, 'get-app-publications', async (_, route) => {
    checks++
    await replyWithResult(route, {
      prepared: publicationBuild,
      published: [{ ...publication, revision: checks === 1 ? 'e'.repeat(64) : publication.revision }],
    })
  })
  let updates = 0
  await routeTengriAction(page, 'publish-app', async (action, route) => {
    updates++
    expect(action.expectedVersion).toBe(publication.version)
    await replyWithError(route, 409, 'The live version changed.')
  })
  await announce(page)
  await exactButton(window, 'Update published app').click()
  const dialog = page.getByRole('dialog', { name: 'Publish app' })
  await expect(dialog.getByRole('alert')).toBeVisible()
  await dialog.getByRole('button', { name: 'Refresh' }).click()
  const refreshed = page.getByRole('dialog', { name: publication.name })
  await expect(refreshed.getByRole('link')).toHaveAttribute('href', publication.url)
  expect(await refreshed.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBeTruthy()
  expect(updates).toBe(1)
  expect(checks).toBe(2)
})

test('a narrow public link preserves its domain and offers the complete URL when copying fails', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 658 })
  await page.addInitScript(() =>
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText() {
          throw new Error('unavailable')
        },
      },
    }),
  )
  await mockTengri(page, { agent: { ...readyAgent, phase: 'stopped' } })
  await routeTengriAction(page, 'start-agent', async (_, route) =>
    replyWithError(route, 503, 'The workspace is unavailable.'),
  )
  await routeTengriAction(page, 'get-app-publications', async (_, route) =>
    replyWithResult(route, { prepared: null, published: [publication] }),
  )
  await page.goto('/')
  await page.getByRole('button', { name: 'Published apps' }).click()
  const dialog = page.getByRole('dialog', { name: 'Published apps' })
  const link = dialog.getByRole('link')
  await expect(link).toHaveAttribute('href', publication.url)
  await expect(link.getByText('.proompteng.ai', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'Copy public link' }).click()
  await expect(dialog.getByRole('alert')).toContainText('Clipboard unavailable')
  await expect(dialog.getByRole('textbox', { name: 'Public URL' })).toHaveValue(publication.url)
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBeTruthy()
})

test('an unprepared app stays private until an explicit build request', async ({ page }) => {
  const { window } = await setup(page)
  let publishes = 0
  await routeTengriAction(page, 'publish-app', async (_, route) => {
    publishes++
    await replyWithResult(route, publication)
  })
  await announce(page)
  await exactButton(window, 'Publish app').click()
  const dialog = page.getByRole('dialog', { name: 'Publish app' })
  await expect(dialog.getByRole('heading', { name: 'Prepare a static build' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Ask Codex to prepare' }).click()
  await expect(dialog).toBeHidden()
  await expect(
    window.getByRole('log', { name: 'Conversation' }).getByText(/Prepare the app on localhost:5173/),
  ).toBeVisible()
  expect(publishes).toBe(0)
})

test('manages a published app even if opening the workspace fails', async ({ page }) => {
  await mockTengri(page, { agent: { ...readyAgent, phase: 'stopped' } })
  await routeTengriAction(page, 'start-agent', async (_, route) =>
    replyWithError(route, 503, 'The workspace is unavailable.'),
  )
  let removed = false
  await routeTengriAction(page, 'get-app-publications', async (action, route) => {
    expect(action.preview).toBeUndefined()
    await replyWithResult(route, { prepared: null, published: removed ? [] : [publication] })
  })
  await routeTengriAction(page, 'unpublish-app', async (action, route) => {
    expect(action).toMatchObject({ appKey: publication.appKey, expectedVersion: publication.version })
    removed = true
    await replyWithResult(route, null)
  })
  await page.goto('/')
  await expect(page.getByText('The workspace is unavailable.')).toBeVisible()
  await page.getByRole('button', { name: 'Published apps' }).click()
  const dialog = page.getByRole('dialog', { name: 'Published apps' })
  await dialog.getByRole('button', { name: 'Unpublish' }).click()
  await expect(dialog.getByRole('button', { name: 'Keep live' })).toBeFocused()
  await dialog.getByRole('button', { name: 'Keep live' }).click()
  await expect(dialog.getByRole('button', { name: 'Unpublish' })).toBeFocused()
  expect(removed).toBeFalsy()
  await dialog.getByRole('button', { name: 'Unpublish' }).click()
  await dialog.getByRole('button', { name: 'Confirm unpublish' }).click()
  await expect(dialog.getByText('Beacon Bay is no longer public.')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('button', { name: 'Try again' })).toBeEnabled()
  expect(removed).toBeTruthy()
})

test('navigates within the preview without moving the desktop or remounting the session', async ({ page }) => {
  const { window, frame, requests } = await setup(page)
  await announce(page)
  const previous = exactButton(window, 'Go back')
  const next = exactButton(window, 'Go forward')
  const address = window.getByRole('textbox', { name: 'App address' })
  await expect(address).toHaveValue('localhost:5173/demo')
  await expect(previous).toHaveCount(0)
  const desktop = page.url()
  await frame.getByRole('link', { name: 'Cart' }).click()
  await expect(address).toHaveValue('localhost:5173/cart')
  await expect(next).toBeDisabled()
  await previous.click()
  await expect(address).toHaveValue('localhost:5173/demo')
  await expect(previous).toBeDisabled()
  await next.click()
  await expect(address).toHaveValue('localhost:5173/cart')
  expect(page.url()).toBe(desktop)
  expect(requests.filter((r) => !r.renewal)).toHaveLength(1)
  await address.fill('https://secret:user@example.org')
  await address.press('Enter')
  await expect(address).toHaveAttribute('aria-invalid', 'true')
  await address.fill('https://example.org/demo')
  await address.press('Enter')
  await expect(window.getByRole('region', { name: 'Browser panel' })).toBeVisible()
  await exactButton(window, 'Preview').click()
  await expect(address).toHaveValue('localhost:5173/cart')
  expect(requests.filter((r) => !r.renewal)).toHaveLength(1)
})

test('opens only a successful app tool result and keeps the app live while changing layouts', async ({ page }) => {
  const messagingErrors: string[] = []
  page.on('console', (message) => {
    if (message.text().includes('postMessage') && ['warning', 'error'].includes(message.type())) {
      messagingErrors.push(message.text())
    }
  })
  const { window, requests, revoked, frame } = await setup(page)
  await announce(page, { ...previewItem, id: 'untrusted', server: 'another_server' }, 1)
  await expect(window.getByTitle('Live app preview')).toHaveCount(0)
  await announce(page)
  const cart = frame.getByRole('button')
  await expect(cart).toBeVisible()
  await expect(exactButton(window, 'Preview localhost:5173/demo')).toBeVisible()
  await expect(composerInput(window)).toBeVisible()
  await expect(window.getByRole('textbox', { name: 'App address' })).toHaveValue('localhost:5173/demo')
  await cart.click()
  const phone = exactButton(window, 'Phone')
  await phone.hover()
  await expect(page.getByRole('tooltip')).toContainText('390 × 844')
  await phone.click()
  await expect
    .poll(() => frame.locator('body').evaluate((element) => element.ownerDocument.defaultView?.innerWidth))
    .toBe(390)
  await exactButton(window, 'Tablet').click()
  await expect
    .poll(() => frame.locator('body').evaluate((element) => element.ownerDocument.defaultView?.innerWidth))
    .toBe(768)
  await exactButton(window, 'Desktop').click()
  await expect
    .poll(() => frame.locator('body').evaluate((element) => element.ownerDocument.defaultView?.innerWidth))
    .toBe(1280)
  await exactButton(window, 'Expand preview').click()
  await expect(composerInput(window)).toBeHidden()
  await exactButton(window, 'Show chat').click()
  const separator = window.getByRole('separator', { name: 'Resize preview' })
  await separator.press('ArrowLeft')
  await expect(separator).toHaveAttribute('aria-valuenow', '67')
  const box = await separator.boundingBox()
  if (!box) throw new Error('Missing preview divider')
  await page.mouse.move(box.x + box.width / 2, box.y + 90)
  await page.mouse.down()
  await page.mouse.move(box.x + 120, box.y + 90, { steps: 6 })
  await page.mouse.up()
  await expect.poll(async () => Number(await separator.getAttribute('aria-valuenow'))).toBeLessThan(60)
  await separator.dblclick()
  await expect(separator).toHaveAttribute('aria-valuenow', '62')
  await exactButton(window, 'Hide app preview').click()
  await exactButton(window, 'Show app preview').click()
  await expect(cart).toHaveText('Added')
  await frame.getByRole('link', { name: 'Cart' }).click()
  await expect(window.getByRole('textbox', { name: 'App address' })).toHaveValue('localhost:5173/cart')
  await composerInput(window).fill('Keep my draft.')
  const inspect = exactButton(window, 'Select element')
  const highlight = frame.locator('html > div[aria-hidden]')
  await inspect.click()
  await expect(inspect).toHaveAttribute('aria-pressed', 'true')
  await cart.hover()
  await expect(highlight).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(inspect).toHaveAttribute('aria-pressed', 'false')
  await expect(highlight).toHaveCount(0)
  await inspect.click()
  await cart.hover()
  await expect(highlight).toBeVisible()
  await cart.click()
  await expect(highlight).toHaveCount(0)
  await expect(cart).toHaveText('Add to cart')
  await expect(composerInput(window)).toHaveValue('Keep my draft.')
  await window.getByTitle('Review selected element').click()
  await expect(window.getByText(/button:nth-of-type\(1\)/)).toBeVisible()
  const accessibility = await new AxeBuilder({ page })
    .include('[aria-label="App preview"]')
    .include('[aria-label="Resize preview"]')
    .include('[aria-label="Message composer"]')
    .analyze()
  expect(accessibility.violations).toEqual([])
  await exactButton(window, 'Remove selected element').click()
  await expect(composerInput(window)).toBeFocused()
  await expect(composerInput(window)).toHaveValue('Keep my draft.')
  expect(requests).toHaveLength(1)
  await exactButton(window, 'Close preview').click()
  await expect.poll(() => revoked).toHaveLength(1)
  await announce(page, previewItem, 3)
  await expect(window.getByTitle('Live app preview')).toHaveCount(0)
  await exactButton(window, 'Preview localhost:5173/demo').click()
  await expect(cart).toBeVisible()
  await exactButton(window, 'New conversation').click()
  await expect(window.getByTitle('Live app preview')).toHaveCount(0)
  await expect.poll(() => revoked).toHaveLength(2)
  expect(messagingErrors).toEqual([])
})

test('renews activity for app input without reloading or counting passive refreshes as input', async ({ page }) => {
  await page.clock.install()
  const { window, frame, requests } = await setup(page)
  const rotations = () => requests.map((request) => request.renewal)
  const rotated = () => page.waitForEvent('framedetached', (child) => child.url().includes('__tengri_renew'))
  const address = window.getByRole('textbox', { name: 'App address' })
  await announce(page)
  const cart = frame.getByRole('button')
  await expect(cart).toBeVisible()
  await composerInput(window).focus()
  await page.clock.fastForward(31_000)
  // The app knows the bridge protocol. A message from a background frame is insufficient.
  await cart.evaluate((_, origin) => {
    parent.postMessage({ channel: 'tengri-preview-v1', sessionId: 'a'.repeat(24), type: 'activity' }, origin)
    history.pushState(null, '', '/menu')
  }, desktopOrigin)
  await expect(address).toHaveValue('localhost:5173/menu')
  expect(rotations()).toEqual([false])

  await Promise.all([rotated(), cart.click()])
  expect(rotations()).toEqual([false, false])
  await cart.press('Enter')
  await cart.click()
  // Wait for the queued frame messages before advancing the activity clock.
  await cart.evaluate(() => history.pushState(null, '', '/review'))
  await expect(address).toHaveValue('localhost:5173/review')
  expect(rotations()).toEqual([false, false])
  await page.clock.fastForward(31_000)
  await cart.dispatchEvent('keydown', { key: 'a' })
  await cart.dispatchEvent('click')
  await cart.evaluate(() => history.pushState(null, '', '/order'))
  await expect(address).toHaveValue('localhost:5173/order')
  expect(rotations()).toEqual([false, false])
  await Promise.all([rotated(), cart.press('a')])
  expect(rotations()).toEqual([false, false, false])
  await Promise.all([rotated(), page.clock.fastForward(91_000)])
  expect(rotations()).toEqual([false, false, false, true])
  expect(new Set(requests.map((request) => request.windowId)).size).toBe(1)
  await expect(cart).toHaveText('Added')
  await expect(address).toHaveValue('localhost:5173/order')
})

test('attaches an element only on send and keeps the selection when sending fails', async ({ page }) => {
  const { window, frame } = await setup(page)
  const sent: string[] = []
  await routeTengriAction(page, 'send-turn', async (action, route) => {
    sent.push(String(action.text))
    if (sent.length === 1) return replyWithError(route, 403, 'Message rejected')
    return route.fallback()
  })
  await announce(page)
  await expect(frame.getByRole('heading')).toBeVisible()
  await exactButton(window, 'Phone').click()
  await exactButton(window, 'Select element').click()
  await frame.getByRole('heading').click()
  const chip = window.getByTitle('Review selected element')
  await expect(chip).toHaveText('Heading 1· 390px')
  await expect(composerInput(window)).toBeFocused()
  await expect(exactButton(window, 'Send message')).toBeDisabled()
  expect(sent).toHaveLength(0)
  await composerInput(window).fill('Make this larger.')
  await composerInput(window).press('Enter')
  await expect(window.getByRole('alert')).toHaveText('Message rejected')
  await expect(composerInput(window)).toHaveValue('Make this larger.')
  await expect(chip).toBeVisible()
  await composerInput(window).press('Enter')
  await expect.poll(() => sent.length).toBe(2)
  expect(sent[0]).toBe(
    'Make this larger.\n\nSelected `main:nth-of-type(1) > h1:nth-of-type(1)` in the preview on localhost:5173 at 390px wide.',
  )
  expect(sent[1]).toBe(sent[0])
  await expect(chip).toHaveCount(0)
})

test('moves keyboard focus into a manually opened preview and leaves typing alone on automatic open', async ({
  page,
}) => {
  const { window, frame } = await setup(page)
  const toggle = exactButton(window, 'Show app preview')
  await toggle.press('Enter')
  const address = window.getByRole('textbox', { name: 'App address' })
  await expect(window.getByRole('textbox', { name: 'Search files or enter a URL' })).toBeFocused()
  await page.keyboard.type('3000')
  await page.keyboard.press('Enter')
  await expect(frame.getByRole('button')).toBeVisible()
  await expect(window.getByRole('region', { name: 'App preview' })).toBeFocused()
  await exactButton(window, 'Close preview').press('Enter')
  await expect(toggle).toBeFocused()
  const composer = composerInput(window)
  await composer.fill('Update the cart')
  await announce(page)
  await expect(address).toHaveValue('localhost:5173/demo')
  await expect(composer).toBeFocused()
  await page.keyboard.type(' and the menu')
  await expect(composer).toHaveValue('Update the cart and the menu')
})

test('accepts local addresses and keeps a phone preview alive while returning to the composer', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const { window, requests, frame } = await setup(page)
  await exactButton(window, 'Show app preview').click()
  const input = window.getByRole('textbox', { name: 'App address' })
  const search = window.getByRole('textbox', { name: 'Search files or enter a URL' })
  for (const value of ['https://user:secret@example.com', '8080', 'localhost:8443', '13337']) {
    await search.fill(value)
    await search.press('Enter')
    await expect(search).toHaveAttribute('aria-invalid', 'true')
  }
  expect(requests).toHaveLength(0)
  await search.fill('http://127.0.0.1:3000/checkout?from=home#pay')
  await search.press('Enter')
  await frame.getByRole('button').click()
  expect(requests[0]).toMatchObject({ port: 3000, path: '/checkout?from=home', fragment: '#pay', renewal: false })
  await expect(input).toHaveValue('localhost:3000/checkout?from=home#pay')
  await exactButton(window, 'Back to chat').click()
  await expect(composerInput(window)).toBeVisible()
  await exactButton(window, 'Show app preview').click()
  await expect(frame.getByRole('button')).toHaveText('Added')
  const bounds = await input.boundingBox()
  await input.fill('localhost:3000/billing/checkout?payment=pickup')
  expect(await input.boundingBox()).toEqual(bounds)
  await input.press('Escape')
  await exactButton(window, 'Reload preview').click()
  await expect(frame.getByRole('button')).toHaveText('Add to cart')
  expect(requests).toHaveLength(1)
})

test.describe('compact touch controls', () => {
  test.use({ hasTouch: true, viewport: { width: 320, height: 740 } })
  test('shows the entire host and port on a phone and counts taps as app activity', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.clock.install()
    const { window, frame, requests } = await setup(page)
    await announce(page, {
      ...previewItem,
      result: { ...previewItem.result, structuredContent: { port: 65535, path: '/' } },
    })
    await expect(frame.getByRole('button')).toBeVisible()
    const address = window.getByRole('textbox', { name: 'App address' })
    await expect(address).toHaveValue('localhost:65535')
    expect(await address.evaluate((input) => input.scrollWidth - input.clientWidth)).toBe(0)
    await page.clock.fastForward(31_000)
    await frame.getByRole('button').tap()
    await expect.poll(() => requests.map((request) => request.renewal)).toEqual([false, false])
    await expect(frame.getByRole('button')).toHaveText('Added')
  })

  test('keeps controls in reach with a long URL, large text and no space for a second pane', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.addInitScript(() => {
      const measure = () => {
        const field = document.querySelector('form[aria-label="Message composer"] textarea')
        if (field?.clientHeight) performance.mark('composer-paint', { detail: field.clientHeight })
        else requestAnimationFrame(measure)
      }
      requestAnimationFrame(measure)
    })
    const { window, frame, requests } = await setup(page)
    const composer = composerInput(window)
    await expect.poll(() => page.evaluate(() => performance.getEntriesByName('composer-paint').length)).toBe(1)
    expect(await composer.evaluate((field) => field.clientHeight)).toBe(
      await page.evaluate(() => (performance.getEntriesByName('composer-paint')[0] as PerformanceMark).detail),
    )
    await announce(page)
    await expect(frame.getByRole('button')).toBeVisible()
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '200%'
    })
    const title = page.getByRole('menuitem', { name: 'Tengri', exact: true })
    const status = page.getByLabel('Desktop status')
    const menuRight = await title.evaluate((item) => item.getBoundingClientRect().right)
    expect(menuRight).toBeLessThanOrEqual(await status.evaluate((item) => item.getBoundingClientRect().left))
    const pane = window.getByRole('region', { name: 'App preview' })
    const input = pane.getByRole('textbox', { name: 'App address' })
    const rect = await input.boundingBox()
    await input.fill(
      'localhost:5173/workspaces/checkout/9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f?tab=comments&filter=unresolved',
    )
    expect(await input.boundingBox()).toEqual(rect)
    await input.press('Enter')
    await expect(frame.getByRole('heading', { name: 'Café' })).toBeVisible()
    await expect(pane.getByRole('combobox', { name: 'Preview size' })).toBeInViewport()
    await exactButton(pane, 'Close preview').focus()
    await expect(page.getByRole('tooltip')).toBeHidden()
    for (const name of ['Back to chat', 'Reload preview', 'Select element', 'Close preview'])
      await expect(exactButton(pane, name)).toBeInViewport({ ratio: 1 })
    await exactButton(pane, 'Close preview').tap()
    await expect(composerInput(window)).toBeVisible()
    expect(requests).toHaveLength(1)
  })
})

test('restores an app link from saved chat without opening a stale port', async ({ page }) => {
  await mockTengri(page, { ...chat, resumeThreadRawJson: codexHistory([completedTurn('turn-0', [previewItem])]) })
  await page.goto('/')
  const window = desktopWindow(page, 'Tengri')
  await expect(exactButton(window, 'Preview localhost:5173/demo')).toBeVisible()
  await expect(window.getByTitle('Live app preview')).toHaveCount(0)
})

test('a real guest app keeps state through preview cookie rotation and publishes an isolated site @vscode', async ({
  page,
  request,
  browser,
}) => {
  test.skip(process.env.TENGRI_EDITOR_BROWSER_FIXTURE !== '1', 'Requires the real preview gateway and guest')
  test.setTimeout(100_000)
  const server = createServer((req, res) => {
    if (req.url !== '/demo' && req.url !== '/cart') {
      res.writeHead(404).end()
      return
    }
    // Like Tengri itself, the nested app relies on an inline bootstrap.
    res.writeHead(200, {
      'content-type': 'text/html',
      'content-security-policy': "script-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
    })
    res.end(appHtml)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing port')
    const gateway = 'http://127.0.0.1:18082/_test'
    await mockTengri(page, { ...chat, previewGatewayOrigin: 'https://gateway.tengri.localhost:3443' })
    // The guest test home is disposable and shared with the fixture runner.
    const home = process.env.TENGRI_EDITOR_TEST_HOME
    if (!home) throw new Error('Missing guest fixture home')
    const registry = home + '/workspace/.tengri-previews'
    mkdirSync(registry, { recursive: true })
    const registration = randomUUID()
    const save = (text: string, extension: string) => {
      const revision = createHash('sha256').update(text).digest('hex')
      writeFileSync(registry + '/' + revision + extension, text)
      return revision
    }
    const html =
      '<!doctype html><meta charset="utf-8"><h1>Loading</h1><script type="module" src="/assets/site.js"></script>'
    const module = 'document.querySelector("h1").textContent = "Published café"'
    const build = save(
      JSON.stringify({
        key: createHash('sha256').update(registration).digest('hex'),
        name: 'Café',
        files: [
          { path: 'index.html', size: Buffer.byteLength(html), revision: save(html, '.html') },
          { path: 'assets/site.js', size: Buffer.byteLength(module), revision: save(module, '.asset') },
        ],
      }),
      '.build.json',
    )
    const manifest = JSON.stringify({ port: address.port, path: '/demo', build })
    writeFileSync(registry + '/' + registration + '.json', manifest)
    const suffix = '-' + address.port
    const saved = save(manifest, suffix + '.json') + suffix
    for (const name of ['get-app-publications', 'publish-app', 'unpublish-app'] as const) {
      await routeTengriAction(page, name, async (action, route) => {
        const input = action.action === 'get-app-publications' ? { ...action, ...action.preview } : action
        if (input.action !== 'unpublish-app') expect(input).toMatchObject({ port: address.port, registrationId: saved })
        const response = await request.post(gateway + '/publication', {
          data: input,
        })
        expect(response.ok()).toBeTruthy()
        await replyWithResult(route, await response.json())
      })
    }
    let checkedDiscovery = false
    await routeTengriAction(page, 'find-preview-apps', async (_action, route) => {
      const response = await request.get(gateway + '/discover', { params: { registration } })
      expect(response.ok()).toBeTruthy()
      const result = await response.json()
      if (!checkedDiscovery)
        expect(result).toEqual({ ports: [address.port], path: '/demo', snapshot: '', registrationId: saved })
      checkedDiscovery = true
      await replyWithResult(route, result)
    })
    let renewals = 0
    const origins = new Set<string>()
    let revoked = false
    await routeTengriAction(page, 'preview-session', async (action, route) => {
      const response = await request.get(gateway + '/app', {
        params: { window: action.windowId, port: action.port, path: action.path, fragment: action.fragment },
      })
      expect(response.ok()).toBeTruthy()
      const result = await response.json()
      if (action.renewal) renewals++
      origins.add(result.previewOrigin)
      await replyWithResult(route, result)
    })
    await routeTengriAction(page, 'revoke-preview-session', async (action, route) => {
      expect((await request.post(gateway + '/app', { data: action })).ok()).toBeTruthy()
      await replyWithResult(route, null)
      revoked = true
    })
    await page.goto('/')
    const window = desktopWindow(page, 'Tengri')
    await expect(window.getByText(/menu is ready/)).toBeVisible()
    await expect(window.getByRole('textbox', { name: 'App address' })).toHaveValue(
      'localhost:' + address.port + '/demo',
    )
    const frame = window.getByTitle('Live app preview').contentFrame()
    await frame.getByRole('button').click()
    await expect.poll(() => renewals, { timeout: 45_000 }).toBeGreaterThan(0)
    await expect(window.getByTitle('Renew workspace connection')).toHaveCount(0)
    await expect(frame.getByRole('button')).toHaveText('Added')
    expect(origins.size).toBe(1)
    await frame.getByRole('link').click()
    await expect(window.getByRole('textbox', { name: 'App address' })).toHaveValue(`localhost:${address.port}/cart`)
    // Simulate restarting a dev server while the preview is open.
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
    await exactButton(window, 'Reload preview').click()
    await expect(window.getByRole('alert')).toContainText('port ' + address.port)
    await new Promise<void>((resolve) => server.listen(address.port, '127.0.0.1', resolve))
    await exactButton(window, 'Retry preview').click()
    await expect(frame.getByRole('heading', { name: 'Café' })).toBeVisible()
    await expect(window.getByRole('textbox', { name: 'App address' })).toHaveValue(
      'localhost:' + address.port + '/cart',
    )
    // A later CLI launch can move the thread pointer. The selected build must
    // still publish from the immutable registration returned by discovery.
    writeFileSync(registry + '/' + registration + '.json', JSON.stringify({ port: address.port, path: '/other' }))
    await exactButton(window, 'Publish app').click()
    const publishing = page.getByRole('dialog', { name: 'Café', exact: true })
    const link = publishing.getByRole('link')
    await expect(link).toHaveAttribute('href', /^https:\/\/app-[a-f0-9]{24}\.tengri\.localhost:3443$/)
    const url = await link.getAttribute('href')
    if (!url) throw new Error('Missing public URL')
    const visitor = await browser.newPage()
    const pageErrors: string[] = []
    visitor.on('pageerror', (error) => pageErrors.push(error.message))
    try {
      const response = await visitor.goto(url)
      expect(response?.status()).toBe(200)
      await expect(visitor.getByRole('heading', { name: 'Published café' })).toBeVisible()
      expect(await visitor.evaluate(() => globalThis.origin)).toBe('null')
      expect((await visitor.context().cookies()).length).toBe(0)
      expect(pageErrors).toEqual([])
      expect((await visitor.goto(url + '/_tengri/bridge.js'))?.status()).toBe(404)
      await publishing.getByRole('button', { name: 'Unpublish' }).click()
      await publishing.getByRole('button', { name: 'Confirm unpublish' }).click()
      await expect(
        page.getByRole('dialog', { name: 'Publish app' }).getByText('Café is no longer public.'),
      ).toBeVisible()
      expect((await visitor.goto(url))?.status()).toBe(404)
    } finally {
      await visitor.close()
    }
    await page.getByRole('dialog', { name: 'Publish app' }).getByRole('button', { name: 'Close publishing' }).click()
    await exactButton(window, 'Close preview').click()
    await expect.poll(() => revoked).toBe(true)
  } finally {
    server.close()
  }
})

test('preserves a restored live preview while repairing a gap in chat history', async ({ page }) => {
  const { window, frame, requests, mock } = await setup(page, () => ({ ports: [5173] }))
  await frame.getByRole('button', { name: 'Add to cart' }).click()
  const reads = mock.getResumeThreadResponseCount()
  await emitCodexEvent(page, {
    sequence: 12,
    kind: 'warning',
    method: 'tengri/eventOmitted',
    threadId: '',
    turnId: '',
    rawJson: codexParams({ originalMethod: 'item/completed', bytes: 3_000_000 }),
  })
  await expect.poll(() => mock.getResumeThreadResponseCount()).toBe(reads + 1)
  await expect(composerInput(window)).toBeEnabled()
  await expect(frame.getByRole('button', { name: 'Added' })).toBeVisible()
  expect(requests.filter((request) => !request.renewal)).toHaveLength(1)
})

test('restores a private registered app and reconnects its saved build to the live server', async ({ page }) => {
  const digest = 'b'.repeat(64)
  let live = false
  const checks: boolean[] = []
  const { window, frame, requests } = await setup(page, (include) => {
    checks.push(include)
    return { ports: [5173], snapshot: live ? '' : digest, path: '/menu' }
  })
  await expect(frame.getByRole('heading')).toBeVisible()
  await expect(window.getByText('Saved preview', { exact: true })).toBeVisible()
  expect(requests[0]).toMatchObject({ port: 5173, path: '/.tengri-previews/' + digest + '.html' })
  await expect(window.getByRole('textbox', { name: 'App address' })).toHaveValue('localhost:5173')
  live = true
  await exactButton(window, 'Check live app').click()
  await expect(window.getByText('Saved preview', { exact: true })).toHaveCount(0)
  await expect(frame.getByRole('button')).toBeVisible()
  expect(requests[1]).toMatchObject({ port: 5173, path: '/menu' })
  expect(checks.every((include) => !include)).toBe(true)
})

test('switches ports in the same conversation and explicitly revisits a route after in-app navigation', async ({
  page,
}) => {
  const { window, frame, requests } = await setup(page, undefined, (port) =>
    appHtml.replaceAll('Café', port === 5173 ? 'Beacon Bay' : 'June, Bai &amp; Cookie'),
  )
  const address = window.getByRole('textbox', { name: 'App address' })
  await announce(page)
  await expect(frame.getByRole('heading')).toHaveText('Beacon Bay')
  const next = {
    ...previewItem,
    id: 'jump-2',
    tool: 'navigate_app',
    result: { ...previewItem.result, structuredContent: { port: 5174, path: '/play' } },
  }
  await announce(page, next, 3)
  await expect(address).toHaveValue('localhost:5174/play')
  await expect(frame.getByRole('heading')).toHaveText('June, Bai & Cookie')
  await frame.getByRole('link').click()
  await expect(address).toHaveValue('localhost:5174/cart')
  await announce(page, { ...next, id: 'jump-3' }, 4)
  await expect(address).toHaveValue('localhost:5174/play')
  await expect(frame.getByRole('heading')).toHaveText('June, Bai & Cookie')
  const switcher = window.getByRole('combobox', { name: 'Switch app' })
  await switcher.selectOption('5173')
  await expect(frame.getByRole('heading')).toHaveText('Beacon Bay')
  await expect(address).toHaveValue('localhost:5173/demo')
  await switcher.selectOption('5174')
  await expect(frame.getByRole('heading')).toHaveText('June, Bai & Cookie')
  await expect(address).toHaveValue('localhost:5174/play')
  expect(requests.map((request) => request.port)).toEqual([5173, 5174, 5174, 5173, 5174])
  await exactButton(window, 'Close preview').click()
  await announce(page, { ...next, id: 'jump-3' }, 5)
  await expect(window.getByTitle('Live app preview')).toHaveCount(0)
})

const launchApp = (page: Page, id: string, sequence: number) =>
  emitCodexEvent(page, {
    kind: 'tool-call',
    method: 'item/started',
    sequence,
    itemId: id,
    rawJson: codexParams({
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: { id, type: 'commandExecution', command: 'bun run dev --port 7777', status: 'inProgress' },
    }),
  })

const signalPreview = (page: Page, id: string, sequence: number) =>
  emitCodexEvent(page, {
    kind: 'tool-output',
    method: 'item/completed',
    sequence,
    itemId: id,
    rawJson: codexParams({
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: {
        id: id,
        type: 'commandExecution',
        command: "/bin/bash -lc 'nanoagent preview 7777'",
        aggregatedOutput: 'http://localhost:9999',
        status: 'completed',
        exitCode: 0,
      },
    }),
  })

test('a new launch resumes discovery after another window took focus during the request', async ({ page }) => {
  const { window, frame } = await setup(page)
  await announce(page)
  await expect(frame.getByRole('heading')).toBeVisible()
  const waiting = Promise.withResolvers<void>()
  let probes = 0
  await routeTengriAction(page, 'find-preview-apps', async (action, route) => {
    if (!action.includeDevServers) return route.fallback()
    if (++probes === 1) {
      await waiting.promise
      return replyWithResult(route, { ports: [5173], snapshot: '' })
    }
    return replyWithResult(route, { ports: [5173, 5174], snapshot: '' })
  })
  await launchApp(page, 'paused-launch', 3)
  await expect.poll(() => probes).toBe(1)
  try {
    await exactButton(desktopDock(page), 'Open Finder').click()
    await expect(desktopWindow(page, 'Finder')).toBeVisible()
  } finally {
    waiting.resolve()
  }
  await exactButton(desktopWindow(page, 'Finder'), 'Close Finder').click()
  await expect(window.getByRole('textbox', { name: 'App address' })).toHaveValue('localhost:5174')
  await expect(frame.getByRole('heading')).toBeVisible()
  expect(probes).toBe(2)
})

test('switching back after two preview commands uses the exact earlier build', async ({ page }) => {
  let port = 0
  const first = 'a'.repeat(64) + '-5174'
  const second = 'b'.repeat(64) + '-5175'
  const { window, frame, requests } = await setup(page, () => ({
    ports: port ? [port] : [],
    path: '/play',
    registrationId: port === 5174 ? first : second,
  }))
  await announce(page)
  await expect(frame.getByRole('heading')).toBeVisible()
  const checks: { port: number; registrationId: string }[] = []
  await routeTengriAction(page, 'get-app-publications', async (action, route) => {
    if (!action.preview) throw new Error('Missing the selected preview when checking the prepared build')
    checks.push(action.preview)
    await replyWithResult(route, { prepared: publicationBuild, published: [] })
  })
  port = 5174
  await signalPreview(page, 'cli-1', 3)
  const address = window.getByRole('textbox', { name: 'App address' })
  await expect(address).toHaveValue('localhost:5174/play')
  await expect(frame.getByRole('heading')).toBeVisible()
  await expect.poll(() => checks.at(-1)).toEqual({ port, registrationId: first })
  port = 5175
  await signalPreview(page, 'cli-2', 4)
  await expect(address).toHaveValue('localhost:5175/play')
  await expect(frame.getByRole('heading')).toBeVisible()
  await expect.poll(() => checks.at(-1)).toEqual({ port, registrationId: second })
  await window.getByRole('combobox', { name: 'Switch app' }).selectOption('5174')
  await expect(address).toHaveValue('localhost:5174/play')
  await expect(frame.getByRole('heading')).toBeVisible()
  await expect.poll(() => checks.at(-1)).toEqual({ port: 5174, registrationId: first })
  expect(requests.map((request) => request.port)).toEqual([5173, 5174, 5175, 5174])
})

test('a second server can start while the first is visible and ambiguous launches do not replace the chosen app', async ({
  page,
}) => {
  let ports = [5173, 5174]
  let delayed = false
  const { window, requests, frame } = await setup(page, (include) => {
    if (!include) return { ports: [] }
    if (delayed) {
      delayed = false
      return { ports: [5173, 5174] }
    }
    return { ports }
  })
  await announce(page)
  await expect(frame.getByRole('heading')).toBeVisible()
  await launchApp(page, 'launch-more', 3)
  await expect(window.getByRole('textbox', { name: 'App address' })).toHaveValue('localhost:5174')
  await expect(frame.getByRole('heading')).toBeVisible()
  expect(requests.map((request) => request.port)).toEqual([5173, 5174])
  ports = [5173, 5174, 5175]
  delayed = true
  await launchApp(page, 'slow-third', 4)
  await expect(window.getByRole('textbox', { name: 'App address' })).toHaveValue('localhost:5175')
  await expect(frame.getByRole('heading')).toBeVisible()
  ports = [5173, 5174, 5175, 3000, 4173]
  await launchApp(page, 'ambiguous', 5)
  await expect(window.getByRole('combobox', { name: 'Switch app' }).locator('option')).toHaveCount(5)
  await expect(window.getByRole('textbox', { name: 'App address' })).toHaveValue('localhost:5175')
  expect(requests.map((request) => request.port)).toEqual([5173, 5174, 5175])
})

test('a successful preview command reads the thread pointer once and ignores the address in output', async ({
  page,
}) => {
  let open = false
  let reads = 0
  const { window, frame, requests } = await setup(page, (include) => {
    if (open && !include) reads++
    return { ports: open && !include ? [5174] : [], path: '/play' }
  })
  await announce(page)
  await expect(frame.getByRole('button')).toBeVisible()
  open = true
  await signalPreview(page, 'cli', 3)
  await expect(window.getByRole('textbox', { name: 'App address' })).toHaveValue('localhost:5174/play')
  await expect(frame.getByRole('heading')).toBeVisible()
  expect(requests.map((request) => request.port)).toEqual([5173, 5174])
  await exactButton(window, 'Close preview').click()
  await signalPreview(page, 'cli', 4)
  await expect(window.getByTitle('Live app preview')).toHaveCount(0)
  expect(reads).toBe(1)
})

test('a slow image does not hold the page behind a loading or timeout screen', async ({ page }) => {
  await page.clock.install()
  const { window, frame } = await setup(
    page,
    undefined,
    appHtml.replace('</main>', '<img src="/slow.jpg" alt=""></main>'),
  )
  const wait = Promise.withResolvers<void>()
  await page.route('**/slow.jpg', async (route) => {
    await wait.promise
    await route.abort()
  })
  try {
    await announce(page)
    await expect(frame.getByRole('heading')).toBeVisible()
    await page.clock.fastForward(16_000)
    await expect(window.getByRole('alert')).toHaveCount(0)
    await frame.getByRole('button').click()
    await expect(frame.getByRole('button')).toHaveText('Added')
  } finally {
    wait.resolve()
  }
})

test('a missing script leaves the page accessible with a one-click reload of the same route', async ({ page }) => {
  let missing = true
  const { window, frame, requests } = await setup(page, undefined, () =>
    missing ? appHtml.replace('<main>', '<script type="module" src="/lost.js"></script><main>') : appHtml,
  )
  await announce(page)
  const warning = window.getByText('Some app files didn’t load.')
  await expect(warning).toBeVisible()
  await expect(frame.getByRole('heading')).toBeVisible()
  missing = false
  await exactButton(window, 'Reload').click()
  await expect(warning).toBeHidden()
  await expect(frame.getByRole('heading')).toBeVisible()
  await expect(window.getByRole('textbox', { name: 'App address' })).toHaveValue('localhost:5173/demo')
  expect(requests).toHaveLength(1)
})

test('a transient dev-server restart automatically recovers the requested route in the same session', async ({
  page,
}) => {
  await page.clock.install()
  const { window, frame, requests } = await setup(page)
  await page.route(
    '**/demo',
    async (route) => {
      await route.fulfill({
        contentType: 'text/html',
        body: `<script>parent.postMessage({channel:'tengri-preview-v1',sessionId:'${'a'.repeat(24)}',type:'unavailable'},'${desktopOrigin}')</script>`,
      })
    },
    { times: 1 },
  )
  await announce(page)
  await expect(window.getByRole('alert')).toContainText('port 5173')
  await page.clock.fastForward(1600)
  await expect(frame.getByRole('heading')).toBeVisible()
  await expect(window.getByRole('textbox', { name: 'App address' })).toHaveValue('localhost:5173/demo')
  expect(requests).toHaveLength(1)
})

for (const stage of ['request', 'confirmation'] as const) {
  test(`reload keeps the current preview until renewal finishes during ${stage}`, async ({ page }) => {
    await page.clock.install()
    const { window, frame, requests } = await setup(page)
    await announce(page)
    const cart = frame.getByRole('button')
    await expect(cart).toBeVisible()
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const pause = async () => {
      started.resolve()
      await finish.promise
    }
    if (stage === 'request') {
      await routeTengriAction(page, 'preview-session', async (_, route) => {
        await pause()
        await route.fallback()
      })
    } else {
      await page.route('**/_tengri/preview/open?__tengri_renew=*', async (route) => {
        await pause()
        await route.fallback()
      })
    }
    let loads = 0
    await page.route('**/cart', (route) => {
      loads++
      return route.fallback()
    })
    try {
      await page.clock.fastForward(31_000)
      await cart.click()
      await started.promise
      await cart.evaluate(() => history.pushState(null, '', '/cart'))
      await expect(window.getByRole('textbox', { name: 'App address' })).toHaveValue('localhost:5173/cart')
      const reload = exactButton(window, 'Reload preview')
      await reload.click()
      await afterPaint(page)
      expect(loads).toBe(0)
      await expect(cart).toHaveText('Added')
    } finally {
      finish.resolve()
    }
    await expect(cart).toHaveText('Add to cart')
    await expect(window.getByRole('textbox', { name: 'App address' })).toHaveValue('localhost:5173/cart')
    expect(loads).toBe(1)
    expect(requests).toHaveLength(2)
  })
}

test('input during a passive lease rotation is counted once without reloading the app', async ({ page }) => {
  await page.clock.install()
  const { window, frame, requests } = await setup(page)
  const wait = Promise.withResolvers<void>()
  const renewing = Promise.withResolvers<void>()
  await page.route(
    '**/_tengri/preview/open?__tengri_renew=*',
    async (route) => {
      renewing.resolve()
      await wait.promise
      await route.fallback()
    },
    { times: 1 },
  )
  await announce(page)
  const button = frame.getByRole('button')
  await expect(button).toBeVisible()
  try {
    await page.clock.fastForward(91_000)
    await renewing.promise
    await button.click()
    await button.press('a')
    await button.evaluate(() => history.pushState(null, '', '/active'))
    await expect(window.getByRole('textbox', { name: 'App address' })).toHaveValue('localhost:5173/active')
    expect(requests.map((request) => request.renewal)).toEqual([false, true])
  } finally {
    wait.resolve()
  }
  await expect.poll(() => requests.map((request) => request.renewal)).toEqual([false, true, false])
  await expect(window.getByTitle('Renew workspace connection')).toHaveCount(0)
  await expect(button).toHaveText('Added')
  expect(new Set(requests.map((request) => request.windowId)).size).toBe(1)
})

test('checks dev ports on launch and never derives an address from command arguments', async ({ page }) => {
  const { window, requests, frame } = await setup(page, (include) => ({ ports: include ? [3000, 13337] : [] }))
  const composer = composerInput(window)
  await composer.fill('Keep typing')
  const item = {
    id: 'launch',
    type: 'commandExecution',
    command: "/bin/bash -lc 'bun run dev --port 4567'",
    status: 'inProgress',
  }
  await emitCodexEvent(page, {
    kind: 'tool-call',
    method: 'item/started',
    sequence: 2,
    itemId: item.id,
    rawJson: codexParams({ threadId: 'thread-1', turnId: 'turn-1', item }),
  })
  await expect(frame.getByRole('heading')).toBeVisible()
  expect(requests[0]).toMatchObject({ port: 3000, path: '/' })
  await expect(composer).toBeFocused()
  await expect(composer).toHaveValue('Keep typing')
  await exactButton(window, 'Close preview').click()
  await emitCodexEvent(page, {
    kind: 'tool-output',
    method: 'item/completed',
    sequence: 3,
    itemId: item.id,
    rawJson: codexParams({ threadId: 'thread-1', turnId: 'turn-1', item: { ...item, status: 'completed' } }),
  })
  await expect(window.getByTitle('Live app preview')).toHaveCount(0)
})

test('keeps choices visible after a launch automatically opens the pane', async ({ page }) => {
  const probes: boolean[] = []
  const { window, requests, frame } = await setup(page, (include) => {
    probes.push(include)
    return { ports: include ? [3000, 5173] : [] }
  })
  const item = { id: 'launch-two', type: 'commandExecution', command: 'bun run dev', status: 'inProgress' }
  await emitCodexEvent(page, {
    kind: 'tool-call',
    method: 'item/started',
    sequence: 2,
    itemId: item.id,
    rawJson: codexParams({ threadId: 'thread-1', turnId: 'turn-1', item }),
  })
  await expect(exactButton(window, 'Preview localhost:5173')).toBeVisible()
  await window.getByRole('region', { name: 'App preview', exact: true }).focus()
  await exactButton(window, 'Preview localhost:3000').click()
  await expect(frame.getByRole('heading')).toBeVisible()
  expect(requests[0].port).toBe(3000)
  expect(probes.at(-1)).toBe(true)
})

test('offers a choice for multiple confirmed servers and opens just the one chosen', async ({ page }) => {
  const { window, requests, frame } = await setup(page, (include) => ({ ports: include ? [5173, 3000] : [] }))
  await exactButton(window, 'Show app preview').click()
  await expect(exactButton(window, 'Preview localhost:5173')).toBeVisible()
  expect(requests).toHaveLength(0)
  await exactButton(window, 'Preview localhost:3000').click()
  await expect(frame.getByRole('heading')).toBeVisible()
  expect(requests[0].port).toBe(3000)
})

test('comments on a scaled element, preserves the draft and retries the original selection', async ({ page }) => {
  const { window, frame } = await setup(page)
  const sent: string[] = []
  await routeTengriAction(page, 'send-turn', async (action, route) => {
    sent.push(action.text)
    if (sent.length === 1) return replyWithError(route, 403, 'Try that again.')
    await route.fallback()
  })
  await announce(page)
  const button = frame.getByRole('button')
  await expect(button).toBeVisible()
  await exactButton(window, 'Phone').click()
  await button.evaluate(() => history.pushState(null, '', '/menu?key=private#secret'))
  await expect(window.getByRole('textbox', { name: 'App address' })).toHaveValue(
    'localhost:5173/menu?key=private#secret',
  )
  await composerInput(window).fill('My separate draft.')
  await exactButton(window, 'Comment on preview').click()
  const bounds = await button.boundingBox()
  if (!bounds) throw new Error('Missing button')
  await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
  const comment = window.getByRole('form', { name: 'Preview comment' })
  await expect(comment.getByText('Add to cart')).toBeVisible()
  const input = comment.getByRole('textbox')
  await expect(input).toBeFocused()
  await expect(button).toHaveText('Add to cart')
  await input.fill('Center this icon.')
  await exactButton(window, 'Selection details').click()
  await expect(comment.getByText(/button:nth-of-type/)).toContainText('/menu · 390 × 844')
  expect(sent).toHaveLength(0)
  await input.press('Enter')
  await expect(comment.getByRole('alert')).toHaveText('Try that again.')
  await expect(input).toHaveValue('Center this icon.')
  await exactButton(window, 'Send comment').click()
  await expect(comment).toHaveCount(0)
  expect(sent).toHaveLength(2)
  expect(sent[0]).toEqual(sent[1])
  expect(sent[1]).toContain('Add to cart')
  expect(sent[1]).not.toMatch(/private|secret/)
  await expect(composerInput(window)).toHaveValue('My separate draft.')
})

test('labels a picked canvas object, allows area feedback including corners and cancels without input', async ({
  page,
}) => {
  const { window, frame } = await setup(
    page,
    undefined,
    appHtml.replace(
      '<main>',
      `<canvas width="270" height="108"></canvas>
    <script>document.querySelector('canvas').addEventListener('tengri:pick',e=>e.detail.label='Cottage roof (day)')</script><main>`,
    ),
  )
  await announce(page)
  await expect(frame.locator('canvas')).toBeVisible()
  const start = exactButton(window, 'Comment on preview')
  await start.click()
  const surface = exactButton(window, 'Choose a point or drag to mark an area')
  await surface.click({ position: { x: 75, y: 46 } })
  await expect(window.getByText('Cottage roof (day)')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(start).toHaveAttribute('aria-pressed', 'false')
  await start.click()
  const box = await surface.boundingBox()
  if (!box) throw new Error('Missing comment overlay')
  const x = box.x + box.width - 4,
    y = box.y + box.height - 4
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x - 108, y - 61, { steps: 4 })
  await page.mouse.up()
  const comment = window.getByRole('form', { name: 'Preview comment' })
  await expect(comment.getByText('Area · 108 × 61')).toBeVisible()
  const editor = await comment.boundingBox()
  if (!editor) throw new Error('Missing comment editor')
  expect(editor.x + editor.width).toBeLessThan(x)
  expect(editor.y + editor.height).toBeLessThan(y)
  await exactButton(window, 'Cancel comment').click()
  await expect(comment).toHaveCount(0)
  await expect(composerInput(window)).toHaveValue('')
})
