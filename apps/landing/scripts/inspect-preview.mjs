// The generic inspector blocks browser writes and sockets. This separate
// client is for the local desktop fixture, which needs Next's HMR socket and
// the sample account, models and workspace catalog to finish loading.
import { existsSync, globSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { chromium } from '@playwright/test'

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '4173' },
    width: { type: 'string', default: '1280' },
    height: { type: 'string', default: '800' },
    selector: { type: 'string' },
    examples: { type: 'boolean', default: false },
    x: { type: 'string' },
    y: { type: 'string' },
  },
})
function integer(key, min, max) {
  const value = Number(values[key])
  if (!Number.isInteger(value) || value < min || value > max || !values[key]) {
    throw new Error('Expected --' + key + ' between ' + min + ' and ' + max)
  }
  return value
}

const port = integer('port', 1024, 65535)
if ([8080, 8443, 13337, 13338, 13339].includes(port)) throw new Error('Reserved port')
const width = integer('width', 240, 2560)
const height = integer('height', 240, 2560)
const point = values.x !== undefined || values.y !== undefined
if (point && values.selector) throw new Error('Choose --selector or a point with --x and --y.')
const x = point ? integer('x', 0, width - 1) : null
const y = point ? integer('y', 0, height - 1) : null
const origin = 'http://127.0.0.1:' + port
const status = await fetch(origin + '/api/tengri', { redirect: 'error', signal: AbortSignal.timeout(5000) })
if (!status.ok || status.headers.get('x-tengri-development-preview') !== '1') {
  throw new Error('Start the local desktop with bun run dev:preview first.')
}
const localChrome = join(homedir(), '.local', 'bin', 'chromium')
const home = mkdtempSync(join(tmpdir(), 'ui-home-'))
process.once('exit', () => rmSync(home, { recursive: true, force: true }))
const env = { HOME: home, TMPDIR: home, LANG: 'C.UTF-8', PATH: process.env.PATH || '' }
const runtime = join(homedir(), '.tengri', 'browser')
if (existsSync(join(runtime, 'runtime-path')) && !process.env.PLATFORM_UI_CHROMIUM) {
  const root = readFileSync(join(runtime, 'runtime-path'), 'utf8').trim()
  if (!root.startsWith(runtime + '/libraries-') || !existsSync(join(root, '.verified'))) {
    throw new Error('Invalid Tengri browser installation')
  }
  env.FONTCONFIG_FILE = join(runtime, 'fonts.conf')
  env.LD_LIBRARY_PATH = [
    join(root, 'usr/lib'),
    join(root, 'lib'),
    ...globSync(join(root, '{usr/lib,lib}/*-linux-gnu')),
  ].join(':')
  env.PATH = join(root, 'usr/bin') + ':' + env.PATH
}
const browser = await chromium.launch({
  env,
  headless: true,
  chromiumSandbox: true,
  executablePath: process.env.PLATFORM_UI_CHROMIUM || (existsSync(localChrome) ? localChrome : undefined),
  args: [
    '--no-proxy-server',
    '--disable-background-networking',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ],
})
try {
  const context = await browser.newContext({
    viewport: { width, height },
    colorScheme: 'dark',
    reducedMotion: 'reduce',
    acceptDownloads: false,
    serviceWorkers: 'block',
  })
  await context.routeWebSocket('**/*', (socket) => {
    const url = new URL(socket.url())
    if (url.origin === 'ws://127.0.0.1:' + port && /^\/_next\/(?:webpack-)?hmr$/.test(url.pathname)) {
      socket.connectToServer()
    } else void socket.close()
  })
  await context.route('**/*', (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== origin || url.username || url.password) return route.abort()
    if (['GET', 'HEAD'].includes(request.method())) return route.continue()
    // The development server refuses any mutations, even from this context.
    if (request.method() === 'POST' && ['/api/tengri', '/api/tengri/connections'].includes(url.pathname)) {
      return route.continue()
    }
    return route.abort()
  })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (error) => errors.push(error.name))
  await page.goto(values.examples ? origin + '/examples' : origin)
  await page.getByRole('textbox', { name: 'Message your agent' }).first().waitFor()
  if (values.examples) {
    const article = page.getByRole('article', { name: 'Codex response' }).last()
    await article.locator('[data-reply="checklist"]').waitFor()
    if (values.selector) await page.locator(values.selector).first().scrollIntoViewIfNeeded()
  }
  const target = await page.evaluate(
    async ({ selector, x, y }) => {
      await document.fonts.ready
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const element = selector ? document.querySelector(selector) : x === null ? null : document.elementFromPoint(x, y)
      if (!element) return null
      const { left, top, width, height } = element.getBoundingClientRect()
      const style = getComputedStyle(element)
      return {
        tag: element.localName,
        label: element.getAttribute('aria-label')?.slice(0, 100),
        box: { left, top, width, height },
        font: style.font,
        color: style.color,
        background: style.backgroundColor,
        radius: style.borderRadius,
        padding: style.padding,
      }
    },
    { selector: values.selector, x, y },
  )
  const path = join(mkdtempSync(join(tmpdir(), 'tengri-ui-')), 'desktop.png')
  await page.screenshot({ path, animations: 'disabled', caret: 'hide' })
  console.log(JSON.stringify({ path, width, height, target, errors }, null, 2))
  if (errors.length || (!target && (point || values.selector))) process.exitCode = 1
} finally {
  await browser.close()
}
