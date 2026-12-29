import type { Page } from '@playwright/test'

// The browser never navigates to the source site. Its origin only exists in
// Playwright, and requests for the test workspace are consumed by page routes.
export const checkOrigin = 'https://workspace.invalid'

// A released desktop retains its production connect-src policy. Playwright
// consumes these connections without forwarding to the gateway.
export function terminalFixtureOrigin(origin: string) {
  return origin === checkOrigin ? 'wss://tengri.proompteng.ai' : 'ws://127.0.0.1:8080'
}

export function desktopTarget(port?: string, release?: string) {
  if (release !== undefined) {
    if (port !== undefined || !/^[a-f0-9]{40}$/.test(release))
      throw new Error('Use --release with a full lowercase merge commit, without --port.')
    return { origin: 'https://proompteng.ai', release }
  }
  port ??= '4173'
  const number = Number(port)
  if (
    String(number) !== port ||
    !Number.isInteger(number) ||
    number < 1024 ||
    number > 65535 ||
    [8080, 8443, 13337, 13338, 13339].includes(number)
  )
    throw new Error('Choose a local app preview port.')
  return { origin: 'http://127.0.0.1:' + number, release: undefined }
}

const icon = /^\/tengri\/icons\/(finder|chrome|tengri|code|terminal|settings|folder|document)\.png$/
const assets = new Set(['/tengri/wallpaper.webp', '/tengri/land.svg', '/favicon.ico', '/favicon.svg'])

export function desktopPath(method: string, input: string) {
  const url = new URL(input)
  if (method !== 'GET' || url.origin !== checkOrigin || url.username || url.password) return null
  if (url.pathname === '/') return '/'
  // Construct asset requests without forwarding browser headers, queries or bodies.
  if (assets.has(url.pathname) || icon.test(url.pathname)) return url.pathname
  if (url.pathname === '/_next/image') {
    const src = url.searchParams.get('url') ?? ''
    const w = url.searchParams.get('w') ?? ''
    if (!icon.test(src) || !['64', '96', '128', '256'].includes(w) || url.searchParams.get('q') !== '75') return null
    return '/_next/image?' + new URLSearchParams({ url: src, w, q: '75' }).toString()
  }
  if (!url.pathname.startsWith('/_next/static/')) return null
  try {
    const parts = url.pathname.slice(1).split('/').map(decodeURIComponent)
    if (parts.some((part) => part === '.' || part === '..' || !/^[\w.@()[\]+~-]+$/.test(part))) return null
    return url.pathname
  } catch {
    return null
  }
}

export function checkRevision(html: string, expected: string) {
  const tags = [...html.matchAll(/<meta\s+([^>]+)>/gi)]
    .map(([tag]) => tag)
    .filter((tag) => /\sname=["']tengri-desktop-revision["']/i.test(tag))
  const actual = tags.length === 1 ? /\scontent=["']([a-f0-9]{40})["']/.exec(tags[0])?.[1] : undefined
  if (actual !== expected)
    throw new Error('Expected desktop ' + expected + ', received ' + (actual ?? 'no unique revision') + '.')
}

type Target = ReturnType<typeof desktopTarget>

async function readDesktop(target: Target, path: string) {
  const response = await fetch(target.origin + path, {
    redirect: 'error',
    credentials: 'omit',
    signal: AbortSignal.timeout(30_000),
  })
  if (response.status !== 200) throw new Error('Desktop read failed for ' + path + ' (' + response.status + ').')
  if (path === '/') {
    if (!response.headers.get('content-type')?.startsWith('text/html')) throw new Error('Expected desktop HTML.')
    if (target.release) checkRevision(await response.clone().text(), target.release)
  }
  return response
}

export async function checkDesktop(target: Target) {
  if (!target.release) {
    const status = await readDesktop(target, '/api/tengri')
    await status.body?.cancel()
    if (status.headers.get('x-tengri-development-preview') !== '1')
      throw new Error('Start the local desktop with bun run dev:preview first.')
  }
  await (await readDesktop(target, '/')).arrayBuffer()
}

type CheckSuite = {
  suites?: CheckSuite[]
  specs?: { tags: string[]; tests: { results: { status: string }[] }[] }[]
}

// Playwright exits successfully for skipped cases. A release check needs a
// single successful execution for each interaction, even if tests move.
export function requireWorkspaceChecks(report: CheckSuite) {
  const required = new Set(
    ['login', 'timeout', 'restore', 'image', 'publish', 'review'].map((name) => 'workspace-' + name),
  )
  function visit(suite: CheckSuite) {
    for (const spec of suite.specs ?? []) {
      const tags = spec.tags.filter((tag) => tag.startsWith('workspace-'))
      const results = spec.tests[0]?.results
      if (
        tags.length !== 1 ||
        !required.delete(tags[0]) ||
        spec.tests.length !== 1 ||
        results?.length !== 1 ||
        results[0].status !== 'passed'
      )
        throw new Error('Incomplete or duplicate workspace check for ' + tags.join(', ') + '.')
    }
    suite.suites?.forEach(visit)
  }
  visit(report)
  if (required.size) throw new Error('Missing workspace checks for ' + [...required].join(', ') + '.')
}

// Reuse the same static files within a release check. Re-read the HTML on
// every navigation to catch a rollout that happens partway through the run.
async function readResource(target: Target, path: string) {
  const response = await readDesktop(target, path)
  const headers: Record<string, string> = {}
  for (const name of ['content-type', 'content-security-policy', 'permissions-policy', 'x-content-type-options']) {
    const value = response.headers.get(name)
    if (value) headers[name] = value
  }
  return { headers, body: Buffer.from(await response.arrayBuffer()) }
}
const assetsByRelease = new Map<string, ReturnType<typeof readResource>>()

// Install before opening any page. A context route also covers popups and
// nested frames. More specific fixture routes handle all simulated writes.
export async function isolateDesktop(page: Page) {
  const target = desktopTarget(process.env.TENGRI_CHECK_PORT, process.env.TENGRI_CHECK_RELEASE)
  const context = page.context()
  page.on('pageerror', (error) => {
    throw error
  })
  await context.routeWebSocket('**/*', (socket) => socket.close())
  await context.route('**/*', async (route) => {
    const request = route.request()
    if (request.method() === 'GET' && request.url() === checkOrigin + '/api/telemetry/config')
      return route.fulfill({ json: {} })
    const path = desktopPath(request.method(), request.url())
    if (!path) {
      await route.abort('blockedbyclient')
      if (request.method() !== 'GET' && request.method() !== 'HEAD')
        throw new Error('Blocked an unhandled ' + request.method() + ' in the workspace check.')
      return
    }
    if (target.release && path !== '/') {
      const key = target.release + path
      const resource = assetsByRelease.get(key) ?? readResource(target, path)
      assetsByRelease.set(key, resource)
      return route.fulfill(await resource)
    }
    await route.fulfill(await readResource(target, path))
  })
}
