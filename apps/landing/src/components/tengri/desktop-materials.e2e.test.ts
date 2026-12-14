import { expect, test } from '@playwright/test'
import { composerInput, desktopDock, desktopWindow, exactButton, mockTengri } from './tengri-desktop.fixture'

test('keeps chat legible with and without translucent window controls', async ({ page }) => {
  await mockTengri(page)
  await page.goto('/')
  const win = desktopWindow(page, 'Tengri')
  await expect(composerInput(win)).toBeEditable()
  const rail = win.getByTestId('agent-conversation-sidebar')
  const plate = desktopDock(page).locator('.tengri-dock-glass')
  const sheet = win.locator('.tengri-chat-sheet')
  const control = exactButton(win, 'Hide conversations')
  const lights = win.getByRole('group', { name: 'Window controls' })
  await expect(rail).toBeVisible()
  await expect(rail).toHaveCSS('backdrop-filter', /blur/)
  await expect(plate).toHaveCSS('backdrop-filter', /blur/)
  const opaque = /^rgb\(\d+, \d+, \d+\)$/
  await expect(sheet).toHaveCSS('background-color', opaque)
  await expect(control).toHaveCSS('cursor', 'default')
  const centers = async () => {
    const a = await lights.boundingBox()
    const b = await control.boundingBox()
    if (!a || !b) throw new Error('Missing toolbar controls')
    expect(b.x).toBeGreaterThan(a.x + a.width)
    expect(Math.abs(a.y + a.height / 2 - b.y - b.height / 2)).toBeLessThan(1)
  }
  await centers()
  await control.click()
  await expect(rail).toBeHidden()
  await expect(exactButton(win, 'Show conversations')).toBeVisible()
  await exactButton(win, 'Show conversations').click()
  await centers()

  const session = await page.context().newCDPSession(page)
  await session.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }],
  })
  for (const target of [rail, plate, sheet]) {
    await expect(target).toHaveCSS('backdrop-filter', 'none')
    await expect(target).toHaveCSS('background-color', opaque)
  }
  await win.getByRole('button', { name: /^Reasoning effort,/ }).click()
  const popup = page.getByRole('dialog').filter({ has: page.getByRole('slider', { name: 'Reasoning effort' }) })
  await expect(popup).toHaveCSS('backdrop-filter', 'none')
  await expect(popup).toHaveCSS('background-color', opaque)
})
