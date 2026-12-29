import { expect, type Page, test } from '@playwright/test'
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
  const glassFilter = (target: typeof rail) =>
    target.evaluate((element) => getComputedStyle(element, '::before').backdropFilter)
  expect(await glassFilter(rail)).toMatch(/blur/)
  expect(await glassFilter(plate)).toMatch(/blur/)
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
  expect(await glassFilter(rail)).toBe('none')
  expect(await glassFilter(plate)).toBe('none')
  for (const target of [rail, plate, sheet]) {
    await expect(target).toHaveCSS('backdrop-filter', 'none')
    await expect(target).toHaveCSS('background-color', opaque)
  }
  await win.getByRole('button', { name: /^Reasoning effort,/ }).click()
  const popup = page.getByRole('dialog').filter({ has: page.getByRole('slider', { name: 'Reasoning effort' }) })
  await expect(popup).toHaveCSS('backdrop-filter', 'none')
  await expect(popup).toHaveCSS('background-color', opaque)
})

// A clipped screenshot changes compositor filter bounds. Sample horizontal
// runs in the full device frame, including the edges of the translucent layer.
async function rowContrasts(page: Page, points: [number, number][], width = 72) {
  const frame = await page.screenshot({ animations: 'disabled', scale: 'device' })
  return page.evaluate(
    async ({ png, points, width }) => {
      const img = new Image()
      img.src = 'data:image/png;base64,' + png
      await img.decode()
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = 1
      const context = canvas.getContext('2d')!
      return points.map(([x, y]) => {
        context.drawImage(
          img,
          Math.round(x * devicePixelRatio),
          Math.round(y * devicePixelRatio),
          width,
          1,
          0,
          0,
          width,
          1,
        )
        const red = context.getImageData(0, 0, width, 1).data.filter((_, i) => i % 4 === 0)
        return Math.max(...red) - Math.min(...red)
      })
    },
    { png: frame.toString('base64'), points, width },
  )
}

test.describe('translucent window edges', () => {
  test.use({ deviceScaleFactor: 2 })

  test('keeps the Dock blur inside all four rounded corners', async ({ page }) => {
    await mockTengri(page)
    await page.setViewportSize({ width: 1120, height: 730 })
    await page.goto('/')
    const plate = desktopDock(page).locator('.tengri-dock-glass')
    await expect(plate).toBeVisible()
    await page.addStyleTag({
      content: `
        [data-tengri-dock-container] { background: repeating-linear-gradient(90deg, white 0 4px, black 4px 8px) }
        [data-tengri-dock] button { visibility: hidden }
      `,
    })
    // Some compositors only clip the blur to its ancestor's rectangular bounds.
    expect(await plate.evaluate((el) => getComputedStyle(el, '::before').clipPath)).toContain('round')
    const box = await plate.boundingBox()
    if (!box) throw new Error('Missing Dock plate')
    const { x, y, width, height } = box
    const samples = await rowContrasts(
      page,
      [
        [x + 2, y + 2],
        [x + width - 10, y + 2],
        [x + 2, y + height - 3],
        [x + width - 10, y + height - 3],
        [x + 100, y + height / 2],
        [x + 100, y + height - 6],
        [x + width - 12, y + height / 2],
      ],
      16,
    )
    expect(Math.min(...samples.slice(0, 4))).toBeGreaterThan(160)
    expect(Math.max(...samples.slice(4))).toBeLessThan(20)
  })

  test('diffuses details behind the rail and a short phone title bar at double density', async ({ page }) => {
    await mockTengri(page)
    await page.setViewportSize({ width: 1140, height: 760 })
    await page.goto('/')
    const win = desktopWindow(page, 'Tengri')
    await expect(composerInput(win)).toBeEditable()
    await page.addStyleTag({
      content: `
      .tengri-window[data-app="tengri"] {
        background: repeating-linear-gradient(to right, white 0 9px, black 9px 18px);
      }
    `,
    })
    const contrast = async (x: number, y: number) => (await rowContrasts(page, [[x, y]]))[0]!
    const expectBlur = async (x: number, y: number) => {
      const filtered = await contrast(x, y)
      const style = await page.addStyleTag({ content: ':root{--tengri-rail-filter:none}' })
      const raw = await contrast(x, y)
      await style.evaluate((el) => {
        if (el instanceof Element) el.remove()
      })
      expect(raw).toBeGreaterThan(50)
      expect(filtered).toBeLessThan(12)
    }
    const rail = win.getByTestId('agent-conversation-sidebar')
    await expect(rail).toBeVisible()
    const side = await rail.boundingBox()
    if (!side) throw new Error('Missing sidebar')
    await expectBlur(side.x + side.width - 43, side.y + 164)
    // The settings sidebar has a different positioning context. A misplaced
    // filter can hide the content even though it still passes hit testing.
    await exactButton(win, 'Tengri settings').click()
    const preferences = win.getByRole('dialog', { name: 'Tengri settings' })
    const heading = await preferences.getByRole('heading', { name: 'Account', exact: true }).boundingBox()
    if (!heading) throw new Error('Missing account heading')
    expect(await contrast(heading.x, heading.y + heading.height / 2)).toBeGreaterThan(150)
    await exactButton(preferences, 'Back to app').click()
    await page.setViewportSize({ width: 365, height: 780 })
    await expect(rail).toBeHidden()
    const bar = await win.locator(':scope > .tengri-titlebar').boundingBox()
    if (!bar) throw new Error('Missing title bar')
    await expectBlur(bar.x + 96, bar.y + bar.height - 7)

    // The compact sidebar overlays the composer. Check the glass below the
    // review shortcut, where a clipped blur leaves the underlying text legible.
    await exactButton(win, 'Show conversations').click()
    const shortcut = await exactButton(rail, 'Code review').boundingBox()
    if (!shortcut) throw new Error('Missing review shortcut')
    await page.addStyleTag({
      content: `
        .tengri-chat-sheet { background: repeating-linear-gradient(90deg, white 0 9px, black 9px 18px) }
        .tengri-chat-sheet > * { visibility: hidden }
      `,
    })
    await expectBlur(shortcut.x + 6, shortcut.y + shortcut.height - 4)
  })
})
