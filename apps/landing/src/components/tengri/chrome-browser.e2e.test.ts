import { expect, request as playwrightRequest, test, type WebSocket as PlaywrightWebSocket } from '@playwright/test'
import { codexModelFixtures } from './codex-models.fixture'

test.use({ deviceScaleFactor: 2 })

test.afterEach(async ({ request }, testInfo) => {
  if (testInfo.status === testInfo.expectedStatus || process.env.TENGRI_EDITOR_BROWSER_FIXTURE !== '1') return
  const response = await request
    .post('http://127.0.0.1:8080/_test/computer', { data: { action: 'screenshot' } })
    .catch(() => null)
  if (!response?.ok()) return
  const value = await response.json()
  const image = value.result?.content?.find((block: { type: string }) => block.type === 'image')
  if (image)
    await testInfo.attach('guest-display-on-failure', {
      body: Buffer.from(image.data, 'base64'),
      contentType: image.mimeType,
    })
})

test('shares a real persistent Chromium browser between the desktop and CUA @browser', async ({
  page,
  request,
  context,
}, testInfo) => {
  test.skip(process.env.TENGRI_EDITOR_BROWSER_FIXTURE !== '1', 'Run the real guest browser acceptance runner')
  test.setTimeout(240_000)
  const sockets: PlaywrightWebSocket[] = []
  await page.addInitScript(() => {
    const NativeWebSocket = window.WebSocket
    let displaySocket: WebSocket | undefined
    Object.defineProperty(window, '__tengriTestDisplaySocket', { get: () => displaySocket })
    window.WebSocket = new Proxy(NativeWebSocket, {
      construct(target, args) {
        const socket = Reflect.construct(target, args) as WebSocket
        if (new URL(String(args[0]), location.href).pathname === '/websockify') displaySocket = socket
        return socket
      },
    })
  })
  const errors: string[] = []
  const signOutActions: string[] = []
  let authenticated = true
  let automaticRenewals = 0
  const leaseExpiries: number[] = []
  page.on('response', async (response) => {
    if (new URL(response.url()).pathname === '/_tengri/bootstrap' && response.ok()) {
      const lease = await response.json().catch(() => null)
      if (lease?.expiresAt) leaseExpiries.push(Date.parse(lease.expiresAt))
    }
  })
  let failRevocation = true
  let browserOrigin = ''
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('websocket', (socket) => {
    if (socket.url().includes('/websockify')) sockets.push(socket)
  })
  const probeBrowser = () => context.request.get(browserOrigin, { ignoreHTTPSErrors: true })
  await page.route('**/api/auth/logout', async (route) => {
    signOutActions.push('sign-out')
    await expect.poll(() => sockets.every((socket) => socket.isClosed())).toBe(true)
    expect((await probeBrowser()).status()).toBe(401)
    authenticated = false
    await route.fulfill({ json: { success: true } })
  })
  await page.route('**/api/tengri', async (route) => {
    if (route.request().method() === 'GET') {
      await route.fulfill({
        json: {
          authenticated,
          authConfigured: true,
          controlPlaneConfigured: true,
          previewGatewayOrigin: 'https://gateway.tengri.localhost:3443',
          user: authenticated
            ? { id: 'browser-test-owner', name: 'Browser test', email: 'browser@example.test', image: null }
            : null,
          agents: authenticated
            ? [
                {
                  id: 'editor-fixture',
                  displayName: 'Tengri',
                  phase: 'ready',
                  architecture: 'amd64',
                  cpuMillis: 4000,
                  memoryMib: 8192,
                  workspaceGib: 32,
                  uid: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
                  power: { idleTimeoutMinutes: 60 },
                  createdAt: '2026-09-08T00:00:00Z',
                  conditions: [],
                },
              ]
            : [],
        },
      })
      return
    }
    if (!authenticated) {
      await route.fulfill({ status: 401, json: { error: 'Authentication is required' } })
      return
    }
    const action = route.request().postDataJSON()
    let result: unknown = null
    if (action.action === 'browser-session') {
      if (action.renewal && !action.windowId.endsWith('-chatgpt')) automaticRenewals++
      const response = await request.get(
        `http://127.0.0.1:18082/_test/browser?window=${encodeURIComponent(action.windowId)}`,
        { timeout: 300_000 },
      )
      expect(response.ok()).toBeTruthy()
      result = await response.json()
      if (!action.windowId.endsWith('-chatgpt')) browserOrigin = (result as { previewOrigin: string }).previewOrigin
    } else if (action.action === 'revoke-editor-sessions') {
      signOutActions.push('revoke-editor-sessions')
      if (failRevocation) {
        await route.fulfill({ status: 503, json: { error: 'Desktop preview sessions could not be revoked' } })
        return
      }
      const response = await request.post('http://127.0.0.1:18082/_test/revoke-desktop-previews')
      expect(response.ok()).toBeTruthy()
    } else if (action.action === 'revoke-preview-session') {
      const response = await request.post('http://127.0.0.1:18082/_test/revoke', { data: action })
      expect(response.ok()).toBeTruthy()
    } else if (action.action === 'list-files') result = { path: action.path, entries: [] }
    else if (action.action === 'find-preview-apps') result = { ports: [], path: '', snapshot: '' }
    else if (action.action === 'codex-account')
      result = { authenticated: true, email: 'browser@example.test', plan: 'pro' }
    else if (action.action === 'codex-login-status') result = { active: false }
    else if (action.action === 'list-terminals') result = { sessions: [] }
    else if (action.action === 'codex-models') result = { models: codexModelFixtures, nextCursor: null }
    else if (action.action === 'list-threads') result = { threads: [], nextCursor: null }
    await route.fulfill({ json: { result } })
  })
  await page.route('**/api/tengri/**/events**', (route) =>
    route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' }),
  )
  const state = async () => {
    const response = await request.get('http://127.0.0.1:8080/_test/browser-state')
    expect(response.ok()).toBeTruthy()
    return response.json()
  }
  const computer = async (arguments_: Record<string, unknown>) => {
    const response = await request.post('http://127.0.0.1:8080/_test/computer', { data: arguments_, timeout: 300_000 })
    expect(response.ok()).toBeTruthy()
    const value = await response.json()
    expect(value.error).toBeUndefined()
    return value.result
  }
  await page.goto('/')
  const agent = page.getByRole('region', { name: 'Tengri window', exact: true })
  await expect(agent.getByRole('textbox', { name: 'Message your agent' })).toBeVisible()
  await page.getByRole('button', { name: 'Open Chrome', exact: true }).click()
  const chrome = page.getByRole('region', { name: 'Chrome window', exact: true })
  const frame = chrome.getByTitle('Chrome browser').contentFrame()
  const canvas = frame.locator('#screen canvas:visible')
  await expect(frame.locator('#screen')).toHaveAttribute('data-connected', 'true', { timeout: 180_000 })
  const browserDocument = await frame.locator('#screen').elementHandle()
  const establishedSockets = sockets.filter((socket) => !socket.isClosed())
  expect(establishedSockets.length).toBeGreaterThan(0)
  const returnControl = frame.getByRole('button', { name: 'Let agent use browser', exact: true })
  if (await returnControl.isVisible()) {
    await returnControl.click()
    await expect(frame.getByRole('button', { name: 'Take control', exact: true })).toBeVisible()
  }
  await expect(chrome.getByText('Starting Chrome…')).not.toBeVisible()
  await expect(chrome.getByRole('textbox', { name: 'Message your agent' })).toHaveCount(0)
  // The initial display is scaled until noVNC finishes resizing the guest.
  await expect
    .poll(async () => {
      const display = (await computer({ action: 'screenshot' })).structuredContent
      const bounds = await canvas.boundingBox()
      return (
        bounds && display.width === Math.round(bounds.width * 2) && display.height === Math.round(bounds.height * 2)
      )
    })
    .toBe(true)
  const surface = (await canvas.boundingBox())!
  const controlBar = (await frame.getByRole('contentinfo', { name: 'Workspace browser controls' }).boundingBox())!
  expect(controlBar.y).toBeGreaterThanOrEqual(surface.y + surface.height)
  await canvas.click({ position: { x: 350, y: 60 } })
  const modifier = process.platform === 'darwin' ? 'Meta' : 'Control'
  const humanUrl = `http://127.0.0.1:8080/_test/site?human=1&run=${Date.now()}`
  await page.keyboard.press(`${modifier}+a`)
  await page.keyboard.type(humanUrl)
  await page.keyboard.press('Enter')
  await expect.poll(async () => (await state()).loaded?.url).toBe(humanUrl)
  await expect.poll(async () => (await state()).loaded?.userAgent).toContain('Chrome/')
  expect((await state()).loaded.devicePixelRatio).toBe(2)
  await frame.getByRole('button', { name: 'Take control', exact: true }).click()
  await expect(frame.getByRole('button', { name: 'Let agent use browser', exact: true })).toBeVisible()
  expect((await computer({ action: 'status' })).structuredContent.userControl).toBe(true)
  await page.keyboard.type('Human input works')
  await expect.poll(async () => (await state()).input?.message).toBe('Human input works')
  await expect.poll(() => leaseExpiries[0]).toBeTruthy()
  const initialExpiry = leaseExpiries.at(-1)!
  const initialRenewalCount = automaticRenewals
  await expect.poll(() => automaticRenewals, { timeout: 70_000 }).toBeGreaterThan(initialRenewalCount)
  await expect.poll(() => Date.now(), { timeout: 70_000 }).toBeGreaterThan(initialExpiry + 1000)
  await expect(frame.locator('#screen')).toHaveAttribute('data-connected', 'true')
  expect(await browserDocument?.evaluate((node) => node.isConnected)).toBe(true)
  expect(establishedSockets.every((socket) => !socket.isClosed())).toBe(true)
  expect((await state()).loaded?.url).toBe(humanUrl)
  expect((await computer({ action: 'status' })).structuredContent.userControl).toBe(true)
  // A dropped display transport must retain the viewer document and the guest's unsent form input.
  await frame.locator('#screen').evaluate(() => {
    const socket = (window as Window & { __tengriTestDisplaySocket?: WebSocket }).__tengriTestDisplaySocket
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error('The real display transport is not open')
    socket.close(4000, 'Fixture transport restart')
  })
  await expect.poll(() => sockets.length).toBeGreaterThan(establishedSockets.length)
  await expect(frame.locator('#screen')).toHaveAttribute('data-connected', 'true')
  expect(await browserDocument?.evaluate((node) => node.isConnected)).toBe(true)
  expect((await state()).loaded?.url).toBe(humanUrl)
  expect((await state()).input?.message).toBe('Human input works')
  expect((await computer({ action: 'status' })).structuredContent.userControl).toBe(true)
  // Reconnect the display's keyboard without changing the guest's retained form focus.
  await canvas.focus()
  await page.keyboard.press('Enter')
  await expect.poll(async () => (await state()).submitted?.message).toBe('Human input works')
  await frame.getByRole('button', { name: 'Let agent use browser', exact: true }).click()
  await expect(frame.getByRole('button', { name: 'Take control', exact: true })).toBeVisible()
  const desktopOrigin = new URL(page.url()).origin
  await context.grantPermissions(['clipboard-write'], { origin: desktopOrigin })
  await context.grantPermissions(['clipboard-write'], { origin: browserOrigin })
  await page.evaluate(() => navigator.clipboard.writeText('Clipboard input works'))
  await page.keyboard.press(`${modifier}+a`)
  await page.keyboard.press(`${modifier}+v`)
  await expect.poll(async () => (await state()).input?.message).toBe('Clipboard input works')
  await page.keyboard.press('Enter')
  await expect.poll(async () => (await state()).submitted?.message).toBe('Clipboard input works')
  await context.grantPermissions(['clipboard-read'], { origin: desktopOrigin })
  await page.evaluate(() => navigator.clipboard.writeText('Host clipboard before guest copy'))
  await page.keyboard.press(`${modifier}+a`)
  await page.keyboard.type('Copied from guest Chrome')
  await expect.poll(async () => (await state()).input?.message).toBe('Copied from guest Chrome')
  await page.keyboard.press(`${modifier}+a`)
  await page.keyboard.press(`${modifier}+c`)
  const copySelection = frame.getByRole('button', { name: 'Copy selected text', exact: true })
  await expect(copySelection).toBeVisible()
  await copySelection.click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('Copied from guest Chrome')
  const screenshot = await computer({ action: 'screenshot' })
  expect(screenshot.isError, screenshot.isError ? JSON.stringify(screenshot.content) : undefined).not.toBe(true)
  expect(screenshot.structuredContent.width).toBeGreaterThan(500)
  expect(screenshot.structuredContent.height).toBeGreaterThan(300)
  const image = screenshot.content.find((block: { type: string }) => block.type === 'image')
  expect(image.mimeType).toBe('image/png')
  const bytes = Buffer.from(image.data, 'base64')
  expect(bytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  await testInfo.attach('agent-sees-shared-chromium', { body: bytes, contentType: 'image/png' })

  const passwordUrl = `http://127.0.0.1:8080/_test/site?password=1&run=${Date.now()}`
  const passwordPage = await computer({ action: 'navigate', url: passwordUrl })
  expect(passwordPage.isError, JSON.stringify(passwordPage.content)).not.toBe(true)
  await expect.poll(async () => (await state()).loaded).toMatchObject({ url: passwordUrl, inputType: 'password' })
  await context.clearPermissions()
  await context.grantPermissions(['clipboard-write'], { origin: desktopOrigin })
  await context.grantPermissions(['clipboard-write'], { origin: browserOrigin })
  await canvas.focus()
  await expect(
    frame.locator('#screen').evaluate(async () => {
      try {
        await navigator.clipboard.readText()
        return null
      } catch (error) {
        return (error as DOMException).name
      }
    }),
  ).resolves.toBe('NotAllowedError')
  const testPassword = 'fixture-only 密碼! ☕'
  await page.evaluate((text) => navigator.clipboard.writeText(text), testPassword)
  await page.keyboard.press(`${modifier}+v`)
  await expect.poll(async () => (await state()).input?.message).toBe(testPassword)
  await expect(frame.locator('#status')).toBeHidden()

  const agentUrl = `http://127.0.0.1:8080/_test/site?agent=1&language=世界&run=${Date.now()}`
  const navigated = await computer({ action: 'navigate', url: agentUrl })
  expect(navigated.isError, JSON.stringify(navigated.content)).not.toBe(true)
  await expect.poll(async () => (await state()).loaded?.url).toBe(new URL(agentUrl).href)
  expect((await state()).loaded.previousCookie).toContain('browser-proof=persistent')
  expect((await state()).loaded.previousStorage).toBe('persistent')
  const { x, y } = (await state()).loaded.messageCenter
  await computer({ action: 'click', x, y })
  const typed = await computer({ action: 'type', text: 'Agent CUA input works: 世界 🌍' })
  expect(typed.isError, JSON.stringify(typed.content)).not.toBe(true)
  await computer({ action: 'key', key: 'Return' })
  await expect.poll(async () => (await state()).submitted?.message).toBe('Agent CUA input works: 世界 🌍')
  await page.screenshot({ path: testInfo.outputPath('human-and-agent-shared-chromium.png') })

  await computer({ action: 'key', key: 'ctrl+t' })
  await computer({ action: 'navigate', url: 'http://127.0.0.1:8080/_test/site?tab=1' })
  await expect.poll(async () => (await state()).loaded?.url).toContain('?tab=1')
  await computer({ action: 'navigate', url: 'http://127.0.0.1:8080/_test/site?second=1' })
  await expect.poll(async () => (await state()).loaded?.url).toContain('?second=1')
  await computer({ action: 'key', key: 'alt+Left' })
  await expect.poll(async () => (await state()).loaded?.url).toContain('?tab=1')
  await computer({ action: 'key', key: 'alt+Right' })
  await expect.poll(async () => (await state()).loaded?.url).toContain('?second=1')
  await computer({ action: 'key', key: 'ctrl+w' })
  const download = await computer({ action: 'navigate', url: 'http://127.0.0.1:8080/_test/download' })
  expect(download.isError, JSON.stringify(download.content)).not.toBe(true)
  await expect.poll(async () => (await state()).download).toBe('CHROMIUM_DOWNLOAD_OK\n')

  await frame.getByRole('button', { name: 'Connect ChatGPT', exact: true }).click()
  const connectionDialog = page.getByRole('alertdialog', { name: 'Connect ChatGPT to Chrome?' })
  await expect(connectionDialog).toBeVisible()
  const downloaded = page.waitForEvent('download')
  await connectionDialog.getByRole('button', { name: 'Download connection', exact: true }).click()
  const connectionFile = await downloaded
  expect(connectionFile.suggestedFilename()).toBe('tengri-browser-connection.json')
  const stream = await connectionFile.createReadStream()
  expect(stream).not.toBeNull()
  const chunks: Buffer[] = []
  for await (const chunk of stream!) chunks.push(chunk)
  const connection = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  await connectionFile.delete()
  expect(connection.version).toBe(1)
  expect(connection.previewOrigin).not.toBe(browserOrigin)
  const externalRequest = await playwrightRequest.newContext({ ignoreHTTPSErrors: true })
  try {
    const launch = new URL(connection.launchUrl)
    const opened = await externalRequest.post(`${launch.origin}${launch.pathname}`, {
      data: { token: launch.hash.slice(1) },
      maxRedirects: 0,
    })
    expect(opened.ok()).toBe(true)
    const location = new URL((await opened.json()).location)
    expect(location.origin).toBe(connection.previewOrigin)
    const bootstrap = await externalRequest.post(`${location.origin}/_tengri/bootstrap`, {
      data: { token: location.hash.slice(1) },
      maxRedirects: 0,
    })
    expect(bootstrap.ok()).toBe(true)
    const mcpUrl = `${connection.previewOrigin}/mcp`
    const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }
    const unauthenticatedMCP = await request.post(mcpUrl, { data: initialize, ignoreHTTPSErrors: true })
    expect(unauthenticatedMCP.status()).toBe(401)
    const initializedMCP = await externalRequest.post(mcpUrl, { data: initialize })
    expect(initializedMCP.ok()).toBe(true)
    const mcpSession = initializedMCP.headers()['mcp-session-id'] ?? ''
    expect(mcpSession).toMatch(/^[a-f0-9]{64}$/)
    let mcpRequestId = 1
    const externalComputer = async (arguments_: Record<string, unknown>) => {
      const response = await externalRequest.post(mcpUrl, {
        data: {
          jsonrpc: '2.0',
          id: ++mcpRequestId,
          method: 'tools/call',
          params: { name: 'computer', arguments: arguments_ },
        },
        headers: { 'Mcp-Session-Id': mcpSession },
        ignoreHTTPSErrors: true,
        timeout: 300_000,
      })
      expect(response.ok()).toBe(true)
      const value = await response.json()
      expect(value.error).toBeUndefined()
      return value.result
    }
    const externalScreenshot = await externalComputer({ action: 'screenshot' })
    expect(externalScreenshot.isError).not.toBe(true)
    expect(externalScreenshot.structuredContent.width).toBe(screenshot.structuredContent.width)
    expect((await computer({ action: 'screenshot' })).isError).toBe(true)
    const externalUrl = `http://127.0.0.1:8080/_test/site?external-mcp=1&run=${Date.now()}`
    expect((await externalComputer({ action: 'navigate', url: externalUrl })).isError).not.toBe(true)
    await expect.poll(async () => (await state()).loaded?.url).toBe(externalUrl)
    const externalTarget = (await state()).loaded.messageCenter
    expect((await externalComputer({ action: 'click', ...externalTarget })).isError).not.toBe(true)
    expect((await externalComputer({ action: 'type', text: 'External MCP input works: 世界 🌍' })).isError).not.toBe(
      true,
    )
    expect((await externalComputer({ action: 'key', key: 'Return' })).isError).not.toBe(true)
    await expect.poll(async () => (await state()).submitted?.message).toBe('External MCP input works: 世界 🌍')

    await frame.getByRole('button', { name: 'Take control', exact: true }).click()
    await expect(frame.getByRole('button', { name: 'Let agent use browser', exact: true })).toBeVisible()
    expect((await computer({ action: 'status' })).structuredContent.userControl).toBe(true)
    expect((await computer({ action: 'screenshot' })).isError).toBe(true)
    expect((await computer({ action: 'type', text: 'must not type' })).isError).toBe(true)
    expect((await externalComputer({ action: 'screenshot' })).isError).toBe(true)
    expect((await externalComputer({ action: 'type', text: 'must not type' })).isError).toBe(true)
    await frame.getByRole('button', { name: 'Let agent use browser', exact: true }).click()
    await expect(frame.getByRole('button', { name: 'Take control', exact: true })).toBeVisible()
    expect((await computer({ action: 'status' })).structuredContent.userControl).toBe(false)
    expect((await externalComputer({ action: 'screenshot' })).isError).not.toBe(true)
    expect((await externalComputer({ action: 'release' })).isError).not.toBe(true)
    expect((await computer({ action: 'screenshot' })).isError).not.toBe(true)
    await chrome.getByRole('button', { name: 'Close Chrome', exact: true }).click()
    await expect(chrome).toHaveCount(0)
    const revokedMCP = await externalRequest.post(mcpUrl, {
      data: { jsonrpc: '2.0', id: ++mcpRequestId, method: 'tools/list' },
      headers: { 'Mcp-Session-Id': mcpSession },
      ignoreHTTPSErrors: true,
    })
    expect(revokedMCP.status()).toBe(401)
  } finally {
    await externalRequest.dispose()
  }
  await expect.poll(() => sockets.length > 0 && sockets.every((socket) => socket.isClosed())).toBe(true)
  await agent.getByRole('button', { name: 'Show app preview', exact: true }).click()
  const sidebarUrl = 'http://side-browser.test:8080/_test/site?from=NewTab&run=' + Date.now()
  const search = agent.getByRole('textbox', { name: 'Search files or enter a URL' })
  await search.fill(sidebarUrl)
  await search.press('Enter')
  await expect.poll(async () => (await state()).loaded?.url, { timeout: 45_000 }).toBe(sidebarUrl)
  await agent.getByRole('button', { name: 'Close preview', exact: true }).click()
  await expect.poll(() => sockets.every((socket) => socket.isClosed())).toBe(true)
  await page.getByRole('button', { name: 'Open Chrome', exact: true }).click()
  await expect(frame.locator('#screen')).toHaveAttribute('data-connected', 'true')
  await computer({ action: 'navigate', url: 'http://127.0.0.1:8080/_test/site?reopened=1' })
  await expect.poll(async () => (await state()).loaded?.url).toContain('?reopened=1')
  expect((await state()).loaded.previousCookie).toContain('browser-proof=persistent')
  expect((await state()).loaded.previousStorage).toBe('persistent')
  await page.screenshot({ path: testInfo.outputPath('separate-tengri-and-chrome.png') })
  expect((await probeBrowser()).ok()).toBe(true)
  await page.getByRole('menuitem', { name: 'Tengri menu', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Sign Out', exact: true }).click()
  await expect(
    page.getByRole('alert').filter({ hasText: 'Desktop preview sessions could not be revoked' }),
  ).toBeVisible()
  expect(signOutActions).toEqual(['revoke-editor-sessions'])
  expect(authenticated).toBe(true)
  expect((await probeBrowser()).ok()).toBe(true)
  failRevocation = false
  await page.getByRole('menuitem', { name: 'Tengri menu', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Sign Out', exact: true }).click()
  await expect(chrome).toHaveCount(0)
  expect(signOutActions).toEqual(['revoke-editor-sessions', 'revoke-editor-sessions', 'sign-out'])
  expect(authenticated).toBe(false)
  expect((await probeBrowser()).status()).toBe(401)
  expect(errors).toEqual([])
})
