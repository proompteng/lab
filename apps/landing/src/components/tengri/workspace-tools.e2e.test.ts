import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import {
  composerInput,
  desktopOrigin,
  desktopWindow,
  exactButton,
  mockTengri,
  previewTicket,
  replyWithResult,
  routeTengriAction,
} from './tengri-desktop.fixture'

async function openTools(page: Page) {
  const mock = await mockTengri(page)
  await page.goto('/')
  const win = desktopWindow(page, 'Tengri')
  const main = composerInput(win)
  await expect(main).toBeEditable()
  await main.fill('Keep my original draft')
  await exactButton(win, 'Show app preview').click()
  const pane = win.getByRole('region', { name: 'App preview', exact: true })
  const search = pane.getByRole('textbox', { name: 'Search files or enter a URL' })
  await expect(search).toBeVisible()
  return { mock, win, pane, search }
}

test('opens files from the keyboard and keeps tabs through a panel switch', async ({ page }) => {
  const { win, pane, search, mock } = await openTools(page)
  await expect(search).toBeFocused()
  for (const name of ['Terminal', 'Side chat', 'Page', 'Files']) await expect(exactButton(pane, name)).toBeInViewport()
  const audit = await new AxeBuilder({ page }).include('[data-app-preview=true]').analyze()
  expect(audit.violations.map((v) => v.id)).toEqual([])
  await search.fill('README')
  await expect(pane.getByText('README.md', { exact: true })).toBeVisible()
  await search.press('Enter')
  await expect(pane.getByText(/persistent Firecracker workspace/)).toBeVisible()
  expect(mock.calls('read-file').at(-1)).toMatchObject({ path: '/workspace/README.md' })
  await exactButton(pane, 'New tab').click()
  await search.fill('src')
  await expect(pane.getByText('/workspace/src', { exact: true })).toBeVisible()
  await search.press('Enter')
  await expect(pane.getByText('main.ts', { exact: true }).first()).toBeVisible()
  await pane.getByRole('tab', { name: 'README.md' }).click()
  await expect(pane.getByText(/persistent Firecracker workspace/)).toBeVisible()
  await exactButton(pane, 'Close preview').click()
  await expect(composerInput(win)).toHaveValue('Keep my original draft')
})

test('writes a Markdown page with a revision guard and recovers an unsaved edit', async ({ page }) => {
  const { win, pane, mock } = await openTools(page)
  await exactButton(pane, 'Page').click()
  const name = pane.getByRole('textbox', { name: 'Page name' })
  const body = pane.getByRole('textbox', { name: 'Page content' })
  await name.fill('README')
  await body.fill('# Light study')
  await exactButton(pane, 'Save').click()
  await expect(pane.getByRole('alert')).toContainText('File changed')
  await name.fill('Island notes')
  await body.press('Control+s')
  await expect(pane.getByRole('status')).toHaveText('Saved to /workspace/Island notes.md')
  await body.fill('## Lighthouse')
  await exactButton(pane, 'Preview Markdown').click()
  await expect(pane.getByRole('heading', { name: 'Lighthouse' })).toBeVisible()
  await exactButton(pane, 'Close preview').click()
  await exactButton(win, 'Show app preview').click()
  await exactButton(pane, 'Page').click()
  await expect(body).toHaveValue('## Lighthouse')
  await exactButton(pane, 'Save').click()
  await expect(pane.getByRole('status')).toHaveText('Saved to /workspace/Island notes.md')
  const writes = mock.calls('write-file')
  expect(writes).toHaveLength(3)
  expect(writes[1]).toMatchObject({ path: '/workspace/Island notes.md', expectedRevision: 'missing' })
  expect(writes[2].expectedRevision).toMatch(/^[a-f0-9]{64}$/)
  await exactButton(pane, 'New tab').click()
  await exactButton(pane, 'Files').click()
  await expect(pane.getByText('Island notes.md', { exact: true }).first()).toBeVisible()
})

test('keeps side chat on a separate thread without a recursive preview', async ({ page }) => {
  const { win, pane, mock } = await openTools(page)
  await exactButton(pane, 'Side chat').click()
  const side = pane.getByRole('region', { name: 'Side chat panel' })
  await expect(exactButton(side, 'Show app preview')).toHaveCount(0)
  await composerInput(side).fill('Review the island')
  await composerInput(side).press('Enter')
  await expect.poll(() => mock.calls('send-turn').length).toBe(1)
  const sideId = mock.calls('send-turn')[0].threadId
  expect(await page.evaluate(() => localStorage.getItem('tengri-thread:microvm-ada'))).toBeNull()
  expect(await page.evaluate(() => localStorage.getItem('tengri-thread:microvm-ada:side'))).toBe(sideId)
  await exactButton(pane, 'New tab').click()
  await expect(composerInput(win)).toHaveValue('Keep my original draft')
  await composerInput(win).press('Enter')
  await expect.poll(() => mock.calls('send-turn').length).toBe(2)
  expect(mock.calls('send-turn')[1].threadId).not.toBe(sideId)
  await pane.getByRole('group', { name: 'Open tools' }).getByRole('button', { name: 'Side chat' }).click()
  await expect(composerInput(side)).toBeVisible()
})

test('uses one real terminal component per tab and terminates on close', async ({ page }) => {
  const { pane, mock } = await openTools(page)
  await exactButton(pane, 'Terminal').click()
  const terminal = pane.getByRole('application', { name: 'Interactive Tengri terminal' })
  await expect(terminal).toBeVisible()
  await expect(pane.locator('[data-connection-state=connected]')).toBeVisible()
  await terminal.click()
  await page.keyboard.type('ls')
  await expect.poll(() => mock.terminalInput.join('')).toBe('ls')
  await exactButton(pane, 'New tab').click()
  const tabs = pane.getByRole('group', { name: 'Open tools' })
  await exactButton(tabs, 'Terminal').click()
  await expect(terminal).toBeVisible()
  expect(mock.calls('create-terminal')).toHaveLength(1)
  await exactButton(pane, 'Close preview').click()
  await expect.poll(() => mock.calls('terminate-terminal').length).toBe(1)
})

test('sends an explicit URL once through the connected Chrome viewer', async ({ page }) => {
  const { pane, search, mock } = await openTools(page)
  const id = '7'.repeat(24)
  const origin = 'https://tengri-' + id + '.proompteng.ai'
  const bridge = readFileSync(__dirname + '/../../../../../services/tengri/src/browser_navigation.js', 'utf8').replace(
    '__TENGRI_DESKTOP_ORIGIN_JSON__',
    JSON.stringify(desktopOrigin),
  )
  await routeTengriAction(page, 'browser-session', (_, route) =>
    replyWithResult(route, {
      id,
      launchUrl: 'https://tengri.proompteng.ai/v1/preview/open#' + previewTicket(1),
      previewOrigin: origin,
      expiresAt: new Date(Date.now() + 1800000).toISOString(),
    }),
  )
  await page.route('https://tengri.proompteng.ai/v1/preview/open**', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<script>location.replace("' + origin + '")</script>' }),
  )
  await page.route(origin + '/**', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body:
        '<body><output></output><script type="module">' +
        'const channel="tengri-browser-v1",sessionId="' +
        id +
        '",screen={dataset:{connected:"true"}}, closed=false;' +
        'const rfb={sendKey(sym,code){const o=document.querySelector("output");if(!code)o.textContent+=String.fromCharCode(sym);if(code==="Enter")o.textContent+="|"}};' +
        bridge +
        '\nparent.postMessage({channel:"tengri-preview-lease-v1",sessionId,type:"renewed",nonce:"",leaseId:"77777777-7777-4777-8777-777777777777",expiresInMs:1800000},"' +
        desktopOrigin +
        '");' +
        'parent.postMessage({channel,sessionId,type:"ready"},"' +
        desktopOrigin +
        '");</script>',
    }),
  )
  await search.fill('https://example.org/one?x=hello')
  expect(mock.calls('browser-session')).toHaveLength(0)
  await search.press('Enter')
  const frame = pane.getByTitle('Chrome browser').contentFrame()
  await expect(frame.locator('output')).toHaveText('https://example.org/one?x=hello|')
  await exactButton(pane, 'New tab').click()
  await search.fill('https://example.org/two')
  await search.press('Enter')
  await expect(frame.locator('output')).toHaveText('https://example.org/one?x=hello|https://example.org/two|')
  expect(mock.calls('search-files')).toHaveLength(0)
  expect(mock.calls('preview-session')).toHaveLength(0)
})

test('keeps the launcher and file cards usable on a narrow phone', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 })
  const { pane, win } = await openTools(page)
  for (const label of ['Terminal', 'Page', 'Side chat', 'Files'])
    await expect(exactButton(pane, label)).toBeInViewport({ ratio: 1 })
  await exactButton(pane, 'More workspace actions').click()
  const check = exactButton(pane, 'Check for running apps')
  await expect(check).toBeInViewport({ ratio: 1 })
  await check.press('Escape')
  await expect(check).toHaveCount(0)
  await exactButton(pane, 'Page').click()
  await exactButton(pane, 'Back to chat').click()
  await expect(composerInput(win)).toHaveValue('Keep my original draft')
})
