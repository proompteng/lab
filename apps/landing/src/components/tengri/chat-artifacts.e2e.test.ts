import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { agentMessage, codexHistory, completedTurn } from './codex.fixture'
import { desktopWindow, mockTengri } from './tengri-desktop.fixture'

test('restored downloads keep their bytes and players stay closed until requested', async ({ page }) => {
  const media = 'June, Bai & Cookie.webm'
  const path = '/workspace/Downloads/' + media
  const message = [
    'The [tour](sandbox:/workspace/Downloads/tour.mp4) is also available.',
    '',
    '[Playroom](' + encodeURI('sandbox:' + path) + ')',
    '[Source](sandbox:/workspace/Downloads/kitten-room.zip)',
    '',
    '[Notes](/workspace/Downloads/readme.md)',
    '',
    '[Outside](sandbox:/outside/demo.pdf)',
    '[Malformed](sandbox:/workspace/Downloads/%2E%2E/other)',
    '',
    '[Web](https://example.org/)',
  ].join('\n')
  await mockTengri(page, {
    savedThread: 'thread-1',
    resumeThreadRawJson: codexHistory([completedTurn('turn-1', [agentMessage('reply-1', message)])]),
  })
  const reads: string[] = []
  await page.context().route('**/api/tengri/artifacts?**', async (route) => {
    const url = new URL(route.request().url())
    const filename = url.searchParams.get('path')!
    reads.push(filename)
    if (url.searchParams.get('media')) return route.fulfill({ status: 404 })
    await route.fulfill({
      headers: { 'content-disposition': 'attachment; filename="' + media + '"' },
      contentType: 'application/octet-stream',
      body: Buffer.from([120, 5, 29, 0, 32, 233]),
    })
  })
  await page.goto('/')
  const win = desktopWindow(page, 'Tengri')
  const video = win.getByRole('link', { name: 'Download ' + media })
  await expect(video).toBeVisible()
  await expect(win.getByRole('link', { name: 'tour' })).toHaveAttribute(
    'href',
    /artifacts\?.*path=%2Fworkspace%2FDownloads%2Ftour.mp4/,
  )
  await expect(win.getByRole('link', { name: 'Web', exact: true })).toHaveAttribute('href', 'https://example.org/')
  await expect(win.getByRole('link', { name: 'Outside' })).toHaveCount(0)
  await expect(win.getByRole('link', { name: 'Malformed' })).toHaveCount(0)
  await expect(win.getByRole('button', { name: 'Preview readme.md' })).toBeVisible()
  await expect(win.locator('video')).toHaveCount(0)
  expect(reads).toHaveLength(0)
  const href = new URL((await video.getAttribute('href'))!, page.url())
  expect(href.origin).toBe(new URL(page.url()).origin)
  expect(href.searchParams.get('agentId')).toBeTruthy()
  expect(href.searchParams.get('path')).toBe(path)
  const started = page.waitForEvent('download')
  await video.click()
  const file = await started
  expect(reads).toEqual([path])
  expect(file.suggestedFilename()).toBe(media)
  expect(readFileSync(await file.path())).toEqual(Buffer.from([120, 5, 29, 0, 32, 233]))
  const show = win.getByRole('button', { name: 'Show player for ' + media })
  await show.focus()
  await page.keyboard.press('Enter')
  await expect(win.getByText(/Playback unavailable/)).toBeVisible()
  expect(reads.every((value) => value === path)).toBeTruthy()
  await win.getByRole('button', { name: 'Close player for ' + media }).click()
  await expect(show).toBeFocused()
})
