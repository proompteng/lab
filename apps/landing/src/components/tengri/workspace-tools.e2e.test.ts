import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'
import { codexHistory, completedTurn } from './codex.fixture'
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

async function openTools(page: Page, options: Parameters<typeof mockTengri>[1] = {}) {
  const mock = await mockTengri(page, options)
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
  await exactButton(pane.getByRole('group', { name: 'Open tools' }), 'README.md').click()
  await expect(pane.getByText(/persistent Firecracker workspace/)).toBeVisible()
  await exactButton(pane, 'Close preview').click()
  await expect(composerInput(win)).toHaveValue('Keep my original draft')
})

test('opens a highlighted file in one click and keeps chat changes separate from file contents', async ({ page }) => {
  const { win, pane, mock } = await openTools(page, {
    savedThread: 'change',
    resumeThreadRawJson: codexHistory([
      completedTurn('files', [
        {
          type: 'fileChange',
          id: 'edit',
          changes: [
            { path: 'src/main.ts', diff: '@@ -1 +1 @@\n-const main = false\n+export const main = true' },
            { path: 'other.ts', diff: '-removed' },
          ],
        },
      ]),
    ]),
  })
  await exactButton(pane, 'Files').click()
  await exactButton(pane, 'Expand preview').click()
  await expect(pane.getByText('Select a file from the workspace tree')).toBeVisible()
  await exactButton(pane, 'Folder /workspace/src').click()
  await exactButton(pane, 'Open /workspace/src/main.ts').click()
  const source = pane.getByRole('region', { name: 'File preview' })
  await expect(source.locator('[data-line="1"]')).toContainText('export const main = true')
  await expect(source.locator('[data-kind="word"]').first()).toHaveText('export')
  await expect(pane.getByRole('navigation', { name: 'File path' })).toHaveText('Workspace/src/main.ts')
  await exactButton(pane, 'Show changes').click()
  await expect(pane.getByRole('region', { name: 'Changes in this chat' })).toContainText('-const main = false')
  await pane.getByRole('button', { name: /Changed files/ }).click()
  await exactButton(pane, 'Open /workspace/other.ts').click()
  await expect(pane.getByRole('region', { name: 'Changes in this chat' })).toContainText('-removed')
  expect(mock.calls('read-file').map((r) => r.path)).toEqual(['/workspace/src/main.ts'])
  await exactButton(pane, 'Close other.ts tab').click()
  await expect(source).toBeVisible()
  await exactButton(pane, 'Find a file').click()
  const filter = pane.getByRole('textbox', { name: 'Filter files' })
  await expect(filter).toBeFocused()
  await filter.fill('readme')
  await expect(exactButton(pane, 'Open /workspace/README.md')).toBeVisible()
  await filter.press('Enter')
  await expect(source.getByRole('heading', { name: 'Tengri' })).toBeVisible()
  await exactButton(pane, 'Show source').click()
  await expect(source.locator('pre')).toContainText('# Tengri')
  await exactButton(pane, 'Preview Markdown').click()
  await exactButton(pane, 'File tree').click()
  await expect(filter).toBeHidden()
  const strip = pane.getByRole('group', { name: 'Open tools' })
  await exactButton(strip, 'Close main.ts tab').click()
  await expect(exactButton(strip, 'README.md')).toHaveAttribute('aria-pressed', 'true')
  await expect(source.getByRole('heading', { name: 'Tengri' })).toBeVisible()
  await exactButton(strip, 'README.md').press('Delete')
  await expect(filter).toBeVisible()
  await exactButton(pane, 'Show chat').click()
  await expect(composerInput(win)).toHaveValue('Keep my original draft')
})

test('keeps the close control inside its own tab and closes a background terminal without changing selection', async ({
  page,
}) => {
  const { pane, mock, search } = await openTools(page)
  await exactButton(pane, 'Terminal').click()
  await expect(pane.locator('[data-connection-state=connected]')).toBeVisible()
  await exactButton(pane, 'New tab').click()
  const strip = pane.getByRole('group', { name: 'Open tools' })
  const close = exactButton(strip, 'Close new tab')
  expect(
    await close.evaluate((button) => {
      const tab = button.parentElement!
      const bounds = tab.getBoundingClientRect()
      const box = button.getBoundingClientRect()
      return (
        tab.querySelector('[aria-pressed=true]')?.textContent === 'New tab' &&
        getComputedStyle(tab).backgroundColor !== 'rgba(0, 0, 0, 0)' &&
        box.right <= bounds.right &&
        box.left > bounds.left
      )
    }),
  ).toBe(true)
  await search.fill('Keep the launch address')
  await exactButton(strip, 'Close Terminal tab').click()
  await expect.poll(() => mock.calls('terminate-terminal').length).toBe(1)
  await expect(search).toHaveValue('Keep the launch address')
  await expect(search).toBeFocused()
  await expect(exactButton(strip, 'New tab')).toHaveAttribute('aria-pressed', 'true')
})

test('fits the tree and selected file separately on a phone and can reopen the tree', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 })
  const { pane } = await openTools(page)
  await exactButton(pane, 'Files').click()
  await exactButton(pane, 'Folder /workspace/src').click()
  await exactButton(pane, 'Open /workspace/src/main.ts').click()
  const tree = pane.getByRole('complementary', { name: 'Workspace files' })
  await expect(tree).toBeHidden()
  await expect(pane.locator('pre')).toContainText('export const main')
  await expect(exactButton(pane, 'File tree')).toBeInViewport({ ratio: 1 })
  const audit = await new AxeBuilder({ page }).include('[data-app-preview=true]').analyze()
  expect(audit.violations.map((v) => v.id)).toEqual([])
  await exactButton(pane, 'File tree').click()
  await expect(tree).toBeVisible()
  await expect(exactButton(tree, 'Open /workspace/src/main.ts')).toHaveAttribute('aria-current', 'true')
  await exactButton(tree, 'Open /workspace/README.md').click()
  await expect(pane.getByText(/persistent Firecracker workspace/)).toBeVisible()
  await expect(exactButton(pane, 'Close README.md tab')).toBeInViewport({ ratio: 1 })
  await expect(exactButton(pane, 'File tree')).toBeInViewport({ ratio: 1 })
})

test('writes a Markdown page with a revision guard and recovers an unsaved edit', async ({ page }) => {
  const { win, pane, mock } = await openTools(page)
  await exactButton(pane, 'Page').click()
  const name = pane.getByRole('textbox', { name: 'Page name' })
  const body = pane.getByRole('textbox', { name: 'Page content' })
  await body.click()
  await expect(body).toBeFocused()
  await expect(body).toHaveCSS('outline-style', 'none')
  await body.press('Shift+Tab')
  await expect(exactButton(pane, 'Save')).toBeFocused()
  await expect(exactButton(pane, 'Save')).toHaveCSS('outline-style', 'solid')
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
  await pane.getByRole('group', { name: 'Open tools' }).getByRole('button', { name: 'Side chat', exact: true }).click()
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
  let sessions = 0
  await routeTengriAction(page, 'browser-session', (_, route) => {
    sessions++
    return replyWithResult(route, {
      id,
      launchUrl: 'https://tengri.proompteng.ai/v1/preview/open#' + previewTicket(1),
      previewOrigin: origin,
      expiresAt: new Date(Date.now() + 1800000).toISOString(),
    })
  })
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
  expect(sessions).toBe(0)
  await search.press('Enter')
  const frame = pane.getByTitle('Chrome browser').contentFrame()
  await expect(frame.locator('output')).toHaveText('https://example.org/one?x=hello|')
  const tools = pane.getByRole('group', { name: 'Open tools' })
  const browserTab = exactButton(tools, 'Browser')
  const files = exactButton(tools, 'Files')
  await exactButton(pane, 'New tab').click()
  await exactButton(pane, 'Files').click()
  await files.press('ArrowLeft')
  await expect(browserTab).toBeFocused()
  await browserTab.press('ArrowDown')
  await expect(files).toBeFocused()
  await files.press('ArrowLeft')
  await expect(browserTab).toBeFocused()
  await exactButton(pane, 'New tab').click()
  await search.fill('https://example.org/two')
  await search.press('Enter')
  await expect(frame.locator('output')).toHaveText('https://example.org/one?x=hello|https://example.org/two|')
  expect(mock.calls('search-files')).toHaveLength(0)
  expect(mock.calls('preview-session')).toHaveLength(0)

  // Chromium already has a tab row. Workspace tools sit to the side on
  // desktop and move below it on narrow panels without replacing the guest.
  const viewer = pane.getByTitle('Chrome browser')
  const rail = (await tools.boundingBox())!
  expect(rail.x + rail.width).toBeLessThanOrEqual((await viewer.boundingBox())!.x)
  await page.setViewportSize({ width: 365, height: 780 })
  await expect(async () => {
    expect(await viewer.evaluate((el) => el.clientWidth)).toBe(1000)
    const phone = (await viewer.boundingBox())!
    expect(phone.width).toBeCloseTo((await pane.boundingBox())!.width, -1)
    expect(phone.y + phone.height).toBeLessThanOrEqual((await tools.boundingBox())!.y)
  }).toPass({ timeout: 10_000 })
  await expect(files).toBeInViewport({ ratio: 1 })
  await expect(exactButton(tools, 'Close Browser tab')).toBeInViewport({ ratio: 1 })
  expect(sessions).toBe(1)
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
