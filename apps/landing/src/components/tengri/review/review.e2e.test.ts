import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'
import type { ReviewPart } from '@/lib/tengri/review-api'
import { composerInput, desktopWindow, exactButton, mockTengri } from '../tengri-desktop.fixture'
import { fixture, headSha } from './sample.fixture'
import { agentMessage, codexHistory, completedTurn } from '../codex.fixture'
import { diffAnchor } from '@/lib/tengri/review-target'

async function setup(page: Page, message?: string) {
  const mock = await mockTengri(page, {
    userId: '12345',
    ...(message
      ? { savedThread: 'review', resumeThreadRawJson: codexHistory([completedTurn('t', [agentMessage('m', message)])]) }
      : {}),
  })
  const sample = fixture()
  const reads: ReviewPart[] = []
  await page.route('**/api/tengri/reviews', (route) => {
    expect(route.request().method()).toBe('POST')
    const queries = route.request().postDataJSON() as { pr: string; part: ReviewPart; sha?: string }[]
    return route.fulfill({
      json: queries.map((query) => {
        reads.push(query.part)
        if (query.pr !== 'studio/sunrise#42') return { error: 'Pull request not found.' }
        return { data: sample[query.part] }
      }),
    })
  })
  await page.goto('/')
  const win = desktopWindow(page, 'Tengri')
  await expect(composerInput(win)).toBeEditable()
  await composerInput(win).fill('Draft to keep')
  await exactButton(win, 'Show app preview').click()
  const pane = win.getByRole('region', { name: 'App preview', exact: true })
  const search = pane.getByRole('textbox', { name: 'Search files or enter a URL' })
  const panel = pane.getByRole('region', { name: 'Code review panel' })
  const open = async () => {
    await search.fill('https://github.com/Studio/Sunrise/pull/42')
    await search.press('Enter')
    await expect(panel.getByRole('heading', { name: sample.pull.title })).toBeVisible()
  }
  return { mock, win, pane, panel, search, sample, reads, open }
}
async function audit(page: Page) {
  const result = await new AxeBuilder({ page }).include('[aria-label="Code review panel"]').analyze()
  expect(result.violations.map((v) => [v.id, v.nodes.map((n) => n.target)])).toEqual([])
}

test('Tengri settings share private review instructions with the inbox without starting a terminal', async ({
  page,
}) => {
  const { pane, win, mock } = await setup(page)
  await exactButton(pane, 'Close preview').click()
  await exactButton(win, 'Tengri settings').click()
  const settings = win.getByRole('dialog', { name: 'Tengri settings' })
  await exactButton(settings, 'Code review').click()
  const guidance = settings.getByRole('textbox', { name: 'Review instructions' })
  await guidance.fill('Review the keyboard flow.')
  await exactButton(settings, 'Save instructions').click()
  await expect(exactButton(settings, 'Save instructions')).toBeDisabled()
  await expect(guidance).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(settings).toBeHidden()
  const review = exactButton(win, 'Code review')
  await expect(review).toHaveAttribute('title', 'Code review')
  const apps = await exactButton(win, 'Apps').boundingBox()
  const preferences = await exactButton(win, 'Tengri settings').boundingBox()
  const shortcut = await review.boundingBox()
  if (!apps || !preferences || !shortcut) throw new Error('All sidebar actions must be visible.')
  expect(shortcut.y).toBe(apps.y)
  expect(shortcut.y).toBe(preferences.y)
  expect(shortcut.x).toBeGreaterThanOrEqual(apps.x + apps.width)
  expect(shortcut.x + shortcut.width).toBeLessThanOrEqual(preferences.x)
  expect(shortcut.width).toBeGreaterThanOrEqual(44)
  expect(shortcut.height).toBe(apps.height)
  await review.click()
  await exactButton(pane, 'Review instructions').click()
  const dialog = page.getByRole('dialog', { name: 'Review instructions' })
  await expect(dialog.getByRole('textbox')).toHaveValue('Review the keyboard flow.')
  await page.keyboard.press('Escape')
  expect(mock.calls('create-terminal')).toHaveLength(0)
  await expect(composerInput(win)).toHaveValue('Draft to keep')
})

test('an earlier revision starts at the commented code and renders priorities without a remote image', async ({
  page,
}) => {
  const { panel, sample, open } = await setup(page)
  const note = sample.comments[0]
  note.line = null
  note.original_line = 48
  note.diff_hunk = '@@ -0,0 +1,48 @@\n' + '+earlier\n'.repeat(42) + '+nearby\n'.repeat(5) + '+reviewed'
  note.body = '**<sub>![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)</sub>  Check this value**'
  note.body += '\n\n[![CI](https://img.shields.io/badge/build-green)](https://github.com/studio/sunrise/actions)'
  await open()
  const thread = panel.locator('[data-note="301"]')
  await expect(thread.getByRole('link', { name: 'CI', exact: true })).toHaveAttribute(
    'href',
    'https://github.com/studio/sunrise/actions',
  )
  await expect(thread.locator('a a')).toHaveCount(0)
  await expect(thread.getByText('P2', { exact: true })).toBeVisible()
  await expect(thread.locator('img[src*="shields.io"]')).toHaveCount(0)
  await expect(thread.getByText('+reviewed', { exact: true })).toBeVisible()
  const earlier = thread.locator('details pre')
  await expect(earlier).toBeHidden()
  await thread.getByText('Show earlier context').click()
  await expect(earlier).toContainText('@@ -0,0 +1,48 @@')
  await expect(earlier).toBeVisible()
})

test('a link to an approval with no summary reveals it even after filtering activity', async ({ page }) => {
  const { pane, panel, win } = await setup(
    page,
    '[PR](https://github.com/studio/sunrise/pull/42) and [approval](https://github.com/studio/sunrise/pull/42#pullrequestreview-201).',
  )
  await exactButton(pane, 'Close preview').click()
  await win.getByRole('link', { name: 'PR', exact: true }).click()
  const approval = panel.locator('[data-review="201"]')
  await expect(approval).toContainText('approved these changes')
  await exactButton(panel, 'Filter activity').click()
  await page.getByRole('menuitem', { name: 'Commits' }).click()
  await expect(approval).toHaveCount(0)
  await win.getByRole('link', { name: 'approval', exact: true }).click()
  await expect(approval).toBeInViewport()
  await expect(panel.getByText('The linked activity isn’t in this review.')).toHaveCount(0)
})

test('opens file and discussion links in assistant messages in the existing PR tab', async ({ page }) => {
  const hash = await diffAnchor('src/view.ts')
  const prefix = 'https://github.com/studio/sunrise/pull/42'
  const { pane, panel, win, mock } = await setup(
    page,
    'Inspect [this change](' + prefix + '/files#diff-' + hash + 'L4) and [the reply](' + prefix + '#discussion_r302).',
  )
  await exactButton(pane, 'Close preview').click()
  await win.getByRole('link', { name: 'this change' }).click()
  await expect(panel.locator('[data-old="4"][data-target]')).toBeVisible()
  await win.getByRole('link', { name: 'the reply' }).click()
  await expect(panel.locator('[data-new="5"][data-target]')).toBeVisible()
  await expect(panel.locator('[data-filename="src/view.ts"]').getByText('Yes, keeping it unchanged.')).toBeVisible()
  await expect(exactButton(pane.getByRole('group', { name: 'Open tools' }), 'Keep the horizon level')).toHaveCount(1)
  expect(mock.calls('browser-session')).toHaveLength(0)
})
test('opens a PR in Tengri, reads activity, checks, connected PRs and pins, and keeps the chat draft', async ({
  page,
}) => {
  const { win, pane, panel, mock, open } = await setup(page)
  await open()
  await exactButton(pane, 'Expand preview').click()
  await expect(panel.getByText('Approved', { exact: true })).toBeVisible()
  await expect(panel.getByText('Team', { exact: true })).toBeVisible()
  await expect(panel.getByText('Agents', { exact: true })).toBeVisible()
  await expect(panel.getByText('Follow-up', { exact: false })).toBeVisible()
  await expect(panel.getByText('bot metadata', { exact: false })).toHaveCount(0)
  await expect(panel.getByText('Verified alignment', { exact: false })).toHaveCount(0)
  await panel.getByRole('button', { name: /left a bot comment/ }).click()
  await expect(panel.locator('strong', { hasText: 'alignment' })).toBeVisible()
  await panel.getByRole('button', { name: /1 failed/ }).click()
  await expect(panel.getByRole('link', { name: /Desktop tests/ })).toHaveAttribute('href', /runs\/10/)
  await audit(page)
  const draft = panel.getByPlaceholder('Leave a comment')
  await draft.fill('Hold this thought')
  await exactButton(panel, 'Comments (4)').click()
  await expect(panel.getByText('Description', { exact: true })).toHaveCount(0)
  await exactButton(panel, 'Overview').click()
  await expect(draft).toHaveValue('Hold this thought')
  await exactButton(panel, 'Filter activity').click()
  await page.getByRole('menuitem', { name: 'Commits' }).click()
  await expect(panel.getByRole('link', { name: 'Adjust width' })).toBeVisible()
  await expect(panel.getByText('Ready for another look')).toHaveCount(0)
  await exactButton(panel, 'Pull request options').click()
  await page.getByRole('menuitem', { name: 'Pin pull request' }).click()
  await exactButton(pane, 'New tab').click()
  await exactButton(pane, 'Code review').click()
  await exactButton(panel, 'studio/sunrise#42').click()
  await expect(
    pane
      .getByRole('group', { name: 'Open tools' })
      .getByRole('button', { name: 'Keep the horizon level', exact: true }),
  ).toHaveCount(1)
  await exactButton(panel, 'Review instructions').click()
  const dialog = page.getByRole('dialog', { name: 'Review instructions' })
  await dialog.getByRole('textbox').fill('Check height too.')
  await exactButton(dialog, 'Save instructions').click()
  await exactButton(panel, 'Review with Codex').click()
  const value = await composerInput(win).inputValue()
  expect(value).toContain('Draft to keep')
  expect(value).toContain(headSha)
  expect(value).toContain('Check height too.')
  expect(value).toContain('Keep the review in this chat')
  await exactButton(win, 'Show conversations').click()
  await exactButton(win, 'Open studio/sunrise#42').click()
  await expect(draft).toHaveValue('Hold this thought')
  await exactButton(win, 'Show conversations').click()
  await exactButton(win, 'Unpin resource studio/sunrise#42').click()
  await expect(exactButton(win, 'Open studio/sunrise#42')).toHaveCount(0)
  expect(mock.calls('create-terminal')).toHaveLength(0)
  expect(mock.calls('codex-run')).toHaveLength(0)
})

test('opening a thread in the compact panel preserves the file tree when expanded', async ({ page }) => {
  const { pane, panel, open } = await setup(page)
  await open()
  await exactButton(panel, 'src/view.ts:5').click()
  const tree = panel.getByRole('navigation', { name: 'Changed files' })
  await expect(panel.locator('[data-new="5"][data-target]')).toBeVisible()
  await expect(tree).toBeHidden()
  await exactButton(pane, 'Expand preview').click()
  await expect(tree).toBeVisible()
  await exactButton(panel, 'Toggle file tree').click()
  await expect(tree).toBeHidden()
  await exactButton(pane, 'Show chat').click()
  await exactButton(panel, 'Toggle file tree').click()
  await exactButton(panel, 'Go to README.md').click()
  await expect(tree).toBeHidden()
  await exactButton(pane, 'Expand preview').click()
  await expect(exactButton(panel, 'Switch to unified diff')).toBeVisible()
  await expect(tree).toBeHidden()
})

test('renders aligned split and unified rows, context, inline threads and revision-aware viewed files', async ({
  page,
}) => {
  const { pane, panel, sample, reads, open } = await setup(page)
  await open()
  await exactButton(pane, 'Expand preview').click()
  await panel.getByRole('button', { name: 'src/view.ts:5' }).click()
  const file = panel.locator('[data-filename="src/view.ts"]')
  const pair = file.locator('[data-old="4"][data-new="4"]')
  await expect(pair.locator('code')).toHaveText(['export const width = 10', 'export const width = 20'])
  await expect(file.locator('[data-new="5"]')).toHaveAttribute('data-target', 'true')
  await expect(file.getByText('Should we preserve height?')).toBeVisible()
  await exactButton(file, 'Expand context above').click()
  await expect(file.locator('[data-new="1"] code').first()).toHaveText('// first')
  await exactButton(file, 'Expand context below').click()
  await expect(file.locator('[data-new="6"] code').first()).toHaveText('// last')
  expect(reads.filter((r) => r === 'blob')).toHaveLength(1)
  await expect(file.locator('[data-new="5"] > [aria-hidden="true"]')).toHaveCSS('background-image', 'none')
  const options = exactButton(panel, 'Diff options')
  const interfaceFont = await options.evaluate((node) => getComputedStyle(node).fontFamily)
  await options.click()
  const split = page.getByRole('menuitem', { name: 'Split view' })
  await expect(split).toHaveCSS('font-family', interfaceFont)
  await expect(split).toHaveCSS('cursor', 'default')
  const menu = page.getByRole('menu').filter({ has: split })
  const panelLeft = await panel.evaluate((node) => node.getBoundingClientRect().left)
  expect(await menu.evaluate((node) => node.getBoundingClientRect().left)).toBeGreaterThanOrEqual(panelLeft)
  await page.keyboard.press('Escape')

  const header = file.locator('button[aria-expanded]').first()
  const mark = exactButton(file, 'Mark as viewed · src/view.ts')
  const undo = exactButton(file, 'Mark as unviewed · src/view.ts')
  await mark.click()
  await expect(panel.getByText('1/2 viewed')).toBeVisible()
  await expect(header).toHaveAttribute('aria-expanded', 'false')
  await expect(pair).toBeHidden()
  await expect(panel.locator('[data-filename="README.md"] [data-row]').first()).toBeVisible()
  await undo.click()
  await expect(header).toHaveAttribute('aria-expanded', 'true')
  await expect(pair).toBeVisible()
  await header.click()
  await mark.click()
  await expect(header).toHaveAttribute('aria-expanded', 'false')
  await header.click()
  await expect(pair).toBeVisible()
  await expect(undo).toHaveAttribute('aria-pressed', 'true')
  await audit(page)
  await exactButton(panel, 'Switch to unified diff').click()
  await expect(file.locator('[data-op=remove] code')).toHaveText('export const width = 10')
  await exactButton(panel, 'Search diff').click()
  const search = panel.getByRole('searchbox')
  await search.pressSequentially('landscape')
  await search.press('Enter')
  await expect(search).toHaveValue('landscape')
  await expect(panel.locator('[data-filename="README.md"] [data-row]')).toBeVisible()
  await expect(panel.locator('[data-filename]')).toHaveCount(1)
  await expect(panel.locator('[data-mark=match]')).toHaveText('Landscape')
  await exactButton(panel, 'Close diff search').click()
  await exactButton(panel, 'Go to src/view.ts').click()
  await exactButton(panel, 'Collapse all files').click()
  await expect(file.locator('[data-new="5"]')).toBeHidden()
  await exactButton(panel, 'Expand all files').click()
  await exactButton(panel, 'Overview').click()
  sample.pull.head.sha = 'e'.repeat(40)
  await exactButton(panel, 'Pull request options').click()
  await page.getByRole('menuitem', { name: 'Refresh pull request' }).click()
  await expect.poll(() => reads.filter((r) => r === 'files').length).toBe(2)
  await exactButton(panel, 'Diff').click()
  await expect(exactButton(file, 'Mark as viewed · src/view.ts')).toHaveAttribute('aria-pressed', 'false')
})

test('recovers from missing repositories, preserves a draft on connection cancel and fits compact panels', async ({
  page,
}) => {
  const { pane, panel, mock, search } = await setup(page)
  await search.fill('studio/sunrise#2')
  await search.press('Enter')
  await expect(panel.getByRole('alert')).toContainText('Pull request not found.')
  await exactButton(panel, 'Review inbox').click()
  const input = panel.getByRole('textbox', { name: 'Open a pull request' })
  await input.fill('https://github.com/studio/sunrise/issues/42')
  await input.press('Enter')
  await expect(panel.getByRole('alert')).toContainText('Enter a GitHub')
  await input.fill('studio/sunrise#42')
  await input.press('Enter')
  const box = panel.getByPlaceholder('Leave a comment')
  await box.fill('Please double check.')
  await exactButton(panel, 'Post comment on GitHub').click()
  const dialog = page.getByRole('dialog', { name: 'Connect to GitHub' })
  await expect(dialog).toContainText('Connecting won’t post anything.')
  const details = dialog.getByText(/Your sign-in details stay in this workspace/)
  await expect(details).toBeHidden()
  await dialog.getByText('How it works').click()
  await expect(details).toBeVisible()
  await exactButton(dialog, 'Cancel').click()
  await expect(box).toHaveValue('Please double check.')
  expect(mock.calls('create-terminal')).toHaveLength(0)
  await exactButton(panel, 'Diff').click()
  await expect(exactButton(panel, 'Switch to split diff')).toBeVisible()
  await exactButton(panel, 'Toggle file tree').click()
  await exactButton(panel, 'Go to README.md').click()
  await expect(panel.getByRole('navigation', { name: 'Changed files' })).toBeHidden()
  expect(await pane.evaluate((e) => e.scrollWidth - e.clientWidth)).toBe(0)
})
