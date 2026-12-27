import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { agentMessage, completedTurn, codexHistory, codexEvent, runningTurn } from '../codex.fixture'
import { composerInput, desktopWindow, mockTengri, emitCodexEvent } from '../tengri-desktop.fixture'

const fence = (view: unknown) => '\x60\x60\x60tengri\n' + JSON.stringify(view) + '\n\x60\x60\x60'
async function restore(page: Page, text: string) {
  await mockTengri(page, {
    savedThread: 'thread-1',
    resumeThreadRawJson: codexHistory([completedTurn('response-turn', [agentMessage('reply', text)])]),
  })
  await page.goto('/')
  const window = desktopWindow(page, 'Tengri')
  const article = window.getByRole('article', { name: 'Codex response' }).last()
  await expect(article).toBeVisible()
  return { article, window }
}

test('charts expose points, keyboard controls and local data exports', async ({ page }) => {
  const { article } = await restore(
    page,
    fence({
      type: 'chart',
      kind: 'line',
      title: 'Recent builds',
      labels: ['Mon', 'Tue', 'Wed'],
      series: [
        { label: 'Tests', values: [35, 10, 8] },
        { label: 'Errors', values: [4, 0, -1] },
      ],
    }),
  )
  const slider = article.getByRole('slider', { name: 'Recent builds values' })
  await slider.focus()
  await page.keyboard.press('ArrowRight')
  await expect(slider).toHaveAttribute('aria-valuetext', 'Tue · Tests 10 · Errors 0')
  await article.getByRole('button', { name: 'Tests' }).click()
  await expect(article.getByRole('button', { name: 'Errors' })).toBeDisabled()
  await article.getByRole('button', { name: 'Data', exact: true }).click()
  const table = article.getByRole('table')
  await expect(table).toBeVisible()
  await article.getByRole('button', { name: 'Sort by Tests' }).click()
  await expect(table.locator('tbody tr').first()).toContainText('Wed')
  await article.getByRole('button', { name: 'Filter Recent builds' }).click()
  await article.getByRole('searchbox').fill('Tue')
  await expect(table.locator('tbody tr')).toHaveCount(1)
  const downloaded = page.waitForEvent('download')
  await article.getByRole('button', { name: 'Download Recent builds as CSV' }).click()
  const file = await downloaded
  expect(readFileSync(await file.path(), 'utf8')).toBe('"Label","Tests","Errors"\r\n"Tue","10","0"')
})

test('calculators, quizzes, checklists, cards and draft actions stay in the chat', async ({ page }) => {
  const quiz = {
    type: 'quiz',
    title: 'Quiz',
    question: 'What is 2+3?',
    options: ['Three', 'Five'],
    answer: 1,
    explanation: 'Two more than three.',
  }
  const checklist = { type: 'checklist', title: 'Tasks', items: [{ label: 'Verify' }] }
  const { article, window } = await restore(
    page,
    [
      fence({ type: 'tabs', title: 'Review', items: [quiz, checklist] }),
      fence({
        type: 'calculator',
        title: 'Duration',
        inputs: [{ id: 'rate', label: 'Speed', value: 2, min: 1, max: 4, step: 1 }],
        outputs: [{ label: 'Length', formula: '60/rate', unit: ' sec' }],
        plot: 'rate',
      }),
      fence({
        type: 'form',
        title: 'Build',
        fields: [{ kind: 'toggle', label: 'Enabled', value: false, id: 'enabled' }],
      }),
      fence({ type: 'writing', title: 'Notes', text: 'First draft' }),
      fence({
        type: 'actions',
        title: 'Feedback',
        items: [{ kind: 'ask', label: 'Try this', text: 'Show a phone layout.' }],
      }),
    ].join('\n\n'),
  )
  await expect(article.getByRole('button', { name: 'Three' })).toBeVisible()
  const audit = await new AxeBuilder({ page })
    .include('[data-reply]')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze()
  expect(audit.violations).toEqual([])
  await article.getByRole('button', { name: 'Three' }).click()
  await expect(article.getByText('Try again')).toBeVisible()
  await article.getByRole('button', { name: 'Five' }).click()
  await expect(article.getByText(quiz.explanation)).toBeVisible()
  await article.getByRole('tab', { name: 'Quiz' }).focus()
  await page.keyboard.press('ArrowRight')
  await article.getByRole('checkbox', { name: 'Verify' }).check()
  await expect(article.getByRole('progressbar')).toHaveAttribute('value', '1')
  await article.getByRole('tab', { name: 'Quiz' }).click()
  await expect(article.getByText(quiz.explanation)).toBeVisible()
  const speed = article.getByRole('slider', { name: 'Speed' })
  const plot = article.getByRole('slider', { name: 'Length values' })
  await expect(plot).toHaveAttribute('aria-valuemax', '4')
  await expect(plot).toHaveAttribute('aria-valuenow', '2')
  await speed.focus()
  await page.keyboard.press('ArrowRight')
  await expect(article.getByText('20 sec')).toBeVisible()
  await expect(plot).toHaveAttribute('aria-valuenow', '3')
  await expect(plot).toHaveAttribute('aria-valuetext', '3 · Length by Speed 20 sec')
  await article.getByRole('region', { name: 'Duration', exact: true }).getByRole('button', { name: 'Reset' }).click()
  await expect(article.getByText('30 sec')).toBeVisible()
  await article.getByRole('checkbox', { name: 'Enabled' }).check()
  await expect(article.getByRole('region', { name: 'Build', exact: true }).locator('pre')).toContainText(
    '"enabled": true',
  )
  await article.getByRole('textbox', { name: 'Edit Notes' }).fill('My notes')
  const input = composerInput(window)
  await input.fill('Keep my draft.')
  await article.getByRole('button', { name: /Try this/ }).click()
  await expect(input).toBeFocused()
  await expect(input).toHaveValue('Keep my draft.\nShow a phone layout.')
  await expect(article.getByRole('textbox', { name: 'Edit Notes' })).toHaveValue('My notes')
})

test('Markdown keeps math out of code and currency, and preserves in-cell links', async ({ page }) => {
  const { article } = await restore(
    page,
    [
      'Budget $10 and $20. Try $x_i + y_i$ or \\(F=ma\\).',
      '$$\\frac{a}{b}$$',
      '\x60\x60\x60math\nx^2\n\x60\x60\x60',
      '\x60\x60\x60ts\nconst example = "$notMath$"\n\x60\x60\x60',
      '| Name | Size |\n|---|---|\n|[Guide](https://example.org/)|1 MiB|',
      '- [ ] Check next build',
      'Source [1](https://example.org/)',
    ].join('\n\n'),
  )
  await expect(article.locator('.katex')).toHaveCount(4)
  await expect(article.getByText('Budget $10 and $20')).toBeVisible()
  await expect(article.locator('code.language-ts [data-syntax=word]')).toHaveText('const')
  await expect(article.getByRole('link', { name: 'Guide' })).toHaveAttribute('href', 'https://example.org/')
  await expect(article.getByRole('link', { name: '1 · example.org' })).toBeVisible()
  await article.getByRole('checkbox').click()
  await expect(article.getByRole('checkbox')).toBeChecked()
})

test('only closed assistant fences activate and unrecognized input stays inert', async ({ page }) => {
  const valid = fence({ type: 'metrics', title: 'Release', items: [{ label: 'Sites', value: '3' }] })
  const bad = fence({
    type: 'actions',
    title: 'Unsafe',
    items: [{ kind: 'link', label: 'Open', url: 'javascript:alert(1)' }],
  })
  await mockTengri(page, {
    savedThread: 'thread-1',
    resumeThreadRawJson: codexHistory([
      runningTurn('turn-1', [
        { id: 'user', type: 'userMessage', content: [{ type: 'text', text: valid }] },
        agentMessage('invalid', bad),
      ]),
    ]),
  })
  await page.goto('/')
  const win = desktopWindow(page, 'Tengri')
  await expect(win.locator('code.language-tengri').last()).toContainText('javascript:')
  await expect(win.getByRole('link', { name: 'Open' })).toHaveCount(0)
  const event = codexEvent({ itemId: 'streamed', method: 'item/agentMessage/delta' })
  await emitCodexEvent(page, { ...event, sequence: 1, text: valid.slice(0, -3) })
  await expect(
    win.getByRole('article', { name: 'Codex response' }).last().getByText('View response data'),
  ).toBeVisible()
  await expect(win.locator('[data-reply]')).toHaveCount(0)
  await emitCodexEvent(page, { ...event, sequence: 2, text: valid.slice(-3) })
  await expect(win.getByRole('region', { name: 'Release', exact: true })).toContainText('Sites')
  await expect(win.locator('[data-reply]')).toHaveCount(1)
})

test('workspace galleries support keyboard navigation, dismissal and restored focus', async ({ page }) => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
    'base64',
  )
  const reads = new Set<string | null>()
  await page.route('**/api/tengri/attachments?*', (route) => {
    reads.add(new URL(route.request().url()).searchParams.get('path'))
    return route.fulfill({ contentType: 'image/png', body: png })
  })
  const { article } = await restore(
    page,
    '![Desktop](/workspace/one.png)\n![Mobile](sandbox:/workspace/Downloads/two.png)',
  )
  const trigger = article.getByRole('button', { name: 'Desktop', exact: true })
  await trigger.click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('img', { name: 'Desktop' })).toBeVisible()
  await page.keyboard.press('ArrowRight')
  await expect(dialog.getByRole('img', { name: 'Mobile' })).toBeVisible()
  await expect(dialog.getByRole('status')).toHaveText('2 / 2')
  await dialog.getByRole('button', { name: 'Next image' }).click()
  await expect(dialog.getByRole('img', { name: 'Desktop' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(trigger).toBeFocused()
  expect(reads).toEqual(new Set(['/workspace/one.png', '/workspace/Downloads/two.png']))
})

test('phone charts, heatmaps and schedules keep overflow local', async ({ page }) => {
  await page.setViewportSize({ width: 365, height: 805 })
  const labels = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun']
  const series = [{ label: 'Sample', values: [1, 2, 3, 1, 3, 6] }]
  const charts = [
    'bar',
    'area',
    'donut',
    'line',
    'pie',
    'horizontal',
    'radar',
    'scatter',
    'heatmap',
    'waterfall',
    'treemap',
    'histogram',
    'funnel',
    'bubble',
    'box',
  ]
  const { article } = await restore(
    page,
    [
      ...charts.map((kind) =>
        fence({
          type: 'chart',
          kind,
          title: kind,
          labels,
          series:
            kind === 'box'
              ? Array.from({ length: 5 }, (_, i) => ({ label: 'P' + i, values: series[0].values.map((x) => x + i) }))
              : series,
          ...(kind === 'bubble' ? { sizes: [1, 2, 3, 4, 2, 1] } : {}),
        }),
      ),
      fence({ type: 'gantt', title: 'Roadmap', labels, items: [{ label: 'Review', start: 2, end: 4 }] }),
      fence({
        type: 'map',
        title: 'Cities',
        items: [
          { label: 'London', lat: 51.5, lon: -0.13 },
          { label: 'Sydney', lat: -33, lon: 151 },
        ],
      }),
    ].join('\n\n'),
  )
  await expect(article.locator('[data-reply]')).toHaveCount(charts.length + 2)
  await article.getByRole('button', { name: 'Zoom in', exact: true }).click()
  await article.getByRole('combobox', { name: 'Select location' }).selectOption('1')
  await expect(article.getByText('Sydney · -33.000°, 151.000°')).toBeVisible()
  expect(await article.evaluate((e) => e.scrollWidth <= e.clientWidth + 1)).toBe(true)
  await expect(article.locator('svg [d*="NaN"], svg [x="NaN"], svg [y="NaN"]')).toHaveCount(0)
})
