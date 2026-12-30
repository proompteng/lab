import AxeBuilder from '@axe-core/playwright'
import { expect, test } from '@playwright/test'
import { agentMessage, codexHistory, codexParams, completedTurn } from './codex.fixture'
import { codexModelFixtures } from './codex-models.fixture'
import { composerInput, desktopWindow, emitCodexEvent, exactButton, mockTengri } from './tengri-desktop.fixture'

test('keeps the context meter scoped to the conversation and drops stale values on a new chat', async ({ page }) => {
  await mockTengri(page, {
    savedThread: 'thread-1',
    resumeThreadRawJson: codexHistory([
      completedTurn('turn-1', [agentMessage('a', '[Reference](https://example.org)')]),
    ]),
  })
  await page.goto('/')
  const win = desktopWindow(page, 'Tengri')
  await expect(composerInput(win)).toBeEditable()
  await expect(win.getByRole('link', { name: 'Reference' })).toHaveCSS('cursor', 'default')
  const ring = win.getByRole('button', { name: /^Context window/ })
  await expect(ring).toHaveAccessibleName(/No token count/)
  const report = async (sequence: number, threadId: string, used: number, capacity: number | null) =>
    emitCodexEvent(page, {
      sequence,
      threadId,
      kind: 'usage',
      method: 'thread/tokenUsage/updated',
      rawJson: codexParams({
        threadId,
        tokenUsage: { total: { totalTokens: 422222 }, last: { totalTokens: used }, modelContextWindow: capacity },
      }),
    })
  await report(51, 'thread-1', 47000, 258000)
  await expect(ring).toHaveAccessibleName(/18% used \(82% left\)/)
  await ring.hover()
  await expect(page.getByText('47k / 258k tokens used')).toBeVisible()
  await report(52, 'thread-2', 150, 200)
  await report(53, 'thread-1', 0, 200)
  await expect(ring).toHaveAccessibleName(/0% used \(100% left\)/)
  await report(54, 'thread-1', 48, null)
  await expect(ring).toHaveAccessibleName(/No token count/)
  await report(55, 'thread-1', 150, 300)
  await expect(ring).toHaveAccessibleName(/50% used/)
  await page.keyboard.press('Escape')
  await exactButton(win, 'New conversation').click()
  await expect(ring).toHaveAccessibleName(/No token count/)
})

test('uses the advertised steps, separates Persistent and retires stored Luna preferences', async ({ page }) => {
  await mockTengri(page, {
    codexModels: [
      { ...codexModelFixtures[0]!, model: 'gpt-5.6-luna', displayName: 'GPT-5.6 Luna' },
      ...codexModelFixtures,
    ],
  })
  await page.addInitScript(() =>
    localStorage.setItem(
      'tengri-codex-options:microvm-ada',
      JSON.stringify({ model: 'gpt-5.6-luna', reasoningEffort: 'low' }),
    ),
  )
  await page.goto('/')
  const win = desktopWindow(page, 'Tengri')
  const trigger = win.getByRole('button', { name: /^Reasoning effort/ })
  await expect(trigger).toHaveText('High')
  await trigger.press('Enter')
  const slider = page.getByRole('slider', { name: 'Reasoning effort' })
  await expect(slider).toBeFocused()
  await expect(slider).toHaveCSS('cursor', 'default')
  await expect(slider).toHaveAttribute('aria-valuetext', 'High')
  await slider.press('End')
  await expect(trigger).toHaveText('Ultra')
  const persist = exactButton(page, 'Persistent')
  await persist.click()
  await expect(persist).toHaveAttribute('aria-pressed', 'true')
  await expect(slider).toHaveAttribute('aria-valuetext', 'Persistent')
  await expect(trigger).toHaveText('Persistent')
  await persist.click()
  await expect(trigger).toHaveText('Ultra')
  await exactButton(page, 'Reset to Low').click()
  await expect(trigger).toHaveText('Low')
  await slider.press('ArrowRight')
  await expect(trigger).toHaveText('Medium')
  const audit = await new AxeBuilder({ page }).include('[data-slot="popover-content"]').analyze()
  expect(audit.violations.map((v) => v.id)).toEqual([])
  await exactButton(page, 'GPT-6.3 Astra').click()
  await expect(page.getByRole('listbox')).toBeVisible()
  await expect(page.getByRole('option', { name: /luna/i })).toHaveCount(0)
  const rows = page.getByRole('option')
  await expect(rows).toHaveCount(2)
  await expect(rows.first()).toHaveCSS('cursor', 'default')
  await expect(rows.first()).toHaveCSS('height', '32px')
  await rows.last().click()
  await expect(trigger).toHaveText('Medium')
  await trigger.click()
  await expect(slider).toHaveAttribute('max', '1')
  await expect(persist).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(trigger).toBeFocused()
})

test('switches speed independently for new and resumed turns and keeps the bolt in sync on a phone', async ({
  page,
}) => {
  const mock = await mockTengri(page, { preserveDraftStorageOnReload: true })
  await page.goto('/')
  const win = desktopWindow(page, 'Tengri')
  const trigger = win.getByRole('button', { name: /^Reasoning effort,/ })
  const bolt = win.getByRole('combobox', { name: 'Model', exact: true }).locator('.lucide-zap')
  const fast = exactButton(page, 'Fast mode')
  await expect(bolt).toHaveCount(0)
  await trigger.click()
  await expect(fast).toHaveAttribute('aria-pressed', 'false')
  await expect(fast).toHaveAccessibleDescription(/more of your allowance/)
  await expect(fast).toHaveCSS('cursor', 'default')
  await expect(fast.locator('svg')).toHaveAttribute('fill', 'none')
  await fast.press('Space')
  await expect(fast).toHaveAttribute('aria-pressed', 'true')
  await expect(fast.locator('svg')).toHaveAttribute('fill', 'currentColor')
  await expect(trigger).toHaveText('High')
  await exactButton(page, 'Reset to Low').click()
  await exactButton(page, 'Persistent').click()
  await expect(fast).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('Escape')
  await expect(bolt).toBeVisible()
  await page.reload()
  await expect(trigger).toHaveText('Persistent')
  await expect(bolt).toBeVisible()
  await composerInput(win).fill('First turn')
  await exactButton(win, 'Send message').click()
  await expect(exactButton(win, 'Stop response')).toBeEnabled()
  for (const call of ['create-thread', 'send-turn'] as const) {
    expect(mock.calls(call)[0]).toMatchObject({ model: 'gpt-6.3-astra', reasoningEffort: 'persistent', fastMode: true })
  }
  await page.setViewportSize({ width: 390, height: 680 })
  await expect(bolt).toBeInViewport()
  await trigger.click()
  await expect(fast).toBeInViewport()
  await fast.click()
  await expect(bolt).toHaveCount(0)
  await expect(fast).toHaveAttribute('aria-pressed', 'false')
  await expect(trigger).toHaveText('Persistent')
  await page.keyboard.press('Escape')
  await emitCodexEvent(page, {
    kind: 'thread-state',
    method: 'turn/completed',
    rawJson: '{"params":{"turn":{"id":"turn-1","status":"completed"}}}',
  })
  await expect(win.getByRole('combobox', { name: 'Model', exact: true })).toBeEnabled()
  await page.reload()
  await expect(trigger).toHaveAccessibleDescription('Standard speed')
  await expect(bolt).toHaveCount(0)
  await composerInput(win).fill('Second turn')
  await exactButton(win, 'Send message').click()
  await expect
    .poll(() => mock.calls('send-turn').at(-1))
    .toMatchObject({
      threadId: 'thread-1',
      text: 'Second turn',
      reasoningEffort: 'persistent',
      fastMode: false,
    })
  expect(mock.calls('create-thread')).toHaveLength(1)
})

test('lets the user clear a saved Fast choice when the catalog stops offering priority', async ({ page }) => {
  await mockTengri(page, { codexModels: [{ ...codexModelFixtures[0]!, serviceTiers: [{ id: 'ultrafast' }] }] })
  await page.addInitScript(() =>
    localStorage.setItem(
      'tengri-codex-options:microvm-ada',
      JSON.stringify({ model: 'gpt-6.3-astra', reasoningEffort: 'medium', fastMode: true }),
    ),
  )
  await page.goto('/')
  const win = desktopWindow(page, 'Tengri')
  await expect(win.getByText(/Fast mode is unavailable/)).toBeVisible()
  await composerInput(win).fill('Review the project')
  await expect(exactButton(win, 'Send message')).toBeDisabled()
  const trigger = win.getByRole('button', { name: /^Reasoning effort,/ })
  await trigger.click()
  const fast = exactButton(page, 'Fast mode')
  await fast.click()
  await expect(fast).toBeDisabled()
  await expect(fast).toHaveAttribute('aria-pressed', 'false')
  await expect(trigger).toHaveText('Medium')
  await page.keyboard.press('Escape')
  await expect(exactButton(win, 'Send message')).toBeEnabled()
})
