import { expect, test } from '@playwright/test'
import { randomBytes } from 'node:crypto'
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { artifactResponse, type DownloadPart } from '../../lib/tengri/artifact-transfer'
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

test('the real guest serves a private download across the editor limit @vscode', async ({ page }) => {
  test.skip(process.env.TENGRI_EDITOR_BROWSER_FIXTURE !== '1', 'Requires the real guest and workspace gateway')
  const home = process.env.TENGRI_EDITOR_TEST_HOME
  if (!home) throw new Error('Missing fixture home')
  const name = 'browser-review.mp4'
  const path = '/workspace/Downloads/' + name
  mkdirSync(home + '/workspace/Downloads', { recursive: true })
  const bytes = randomBytes(4 * 1024 * 1024 + 71)
  writeFileSync(home + path, bytes)
  const message = '[Motion review](sandbox:' + path + ')'
  await mockTengri(page, {
    savedThread: 'thread-1',
    resumeThreadRawJson: codexHistory([completedTurn('turn-1', [agentMessage('review', message)])]),
  })
  const seen: DownloadPart[] = []
  await page.context().route('**/api/tengri/artifacts?**', async (route) => {
    expect(new URL(route.request().url()).searchParams.get('path')).toBe(path)
    const response = await artifactResponse(
      new Request(route.request().url(), { headers: route.request().headers() }),
      path,
      bytes.length,
      async (part) => {
        seen.push(part)
        const url = new URL('http://127.0.0.1:18082/_test/download')
        url.searchParams.set('offset', String(part.offset))
        url.searchParams.set('length', String(part.length))
        if (part.version) url.searchParams.set('version', part.version)
        const result = await fetch(url)
        expect(result.ok).toBe(true)
        return {
          content: new Uint8Array(await result.arrayBuffer()),
          size: Number(result.headers.get('x-file-size')),
          version: result.headers.get('x-file-version') ?? '',
        }
      },
    )
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    })
  })
  await page.goto('/')
  const started = page.waitForEvent('download')
  await desktopWindow(page, 'Tengri')
    .getByRole('link', { name: 'Download ' + name })
    .click()
  const download = await started
  expect(download.suggestedFilename()).toBe(name)
  expect(readFileSync(await download.path()).equals(bytes)).toBe(true)
  expect(seen.map((p) => p.offset)).toEqual([0, 2 << 20, 4 << 20])
  expect(seen[0].version).toBeUndefined()
  expect(seen[1].version).toMatch(/^[0-9a-f]{64}$/)
  expect(seen[2].version).toBe(seen[1].version)
})
