// Development only. This server never loads an authenticated desktop or
// forwards API calls to the control plane. Edit the actual Next sources and
// submit selections from the enclosing, signed-in Tengri window.
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, get } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import next from 'next'
import { codexModelFixtures } from '../src/components/tengri/codex-models.fixture.ts'
import { readyAgent, user } from '../src/components/tengri/desktop.fixture.ts'

const examples = process.argv.includes('--examples') ? await import('./reply-examples.mjs') : null
const port = Number(process.argv[2] || 4173)
if (!Number.isInteger(port) || port < 1024 || port > 65535 || [8080, 8443, 13337, 13338, 13339].includes(port)) {
  throw new Error('Choose an available app preview port.')
}
const hostname = '127.0.0.1'
const local = 'http://' + hostname + ':' + port
const directory = mkdtempSync(join(tmpdir(), 'tengri-dev-preview-'))
process.once('exit', () => rmSync(directory, { recursive: true, force: true }))
for (const file of ['oidc-secret', 'TENGRI_INTERNAL_HMAC_SECRET']) {
  writeFileSync(join(directory, file), randomBytes(32).toString('hex'), { mode: 0o600 })
}
// Deliberately synthetic, shared only by the local desktop and its labelled example.
const sampleRevision = '8d2f61b79c'.repeat(4)
Object.assign(process.env, {
  APP_SOURCE_REVISION: sampleRevision,
  NODE_ENV: 'development',
  NEXT_TELEMETRY_DISABLED: '1',
  TENGRI_LOCAL_PREVIEW: '1',
  TENGRI_BFF_SECRET_DIR: directory,
  PLATFORM_WEB_ORIGIN: 'https://desktop.invalid',
  PLATFORM_OIDC_ISSUER: 'https://issuer.invalid',
  PLATFORM_OIDC_CLIENT_SECRET_FILE: join(directory, 'oidc-secret'),
  PLATFORM_OIDC_CLIENT_ID: 'tengri-preview',
  OFZ_GRPC_ENDPOINT: 'localhost:65535',
  TENGRI_GRPC_ENDPOINT: 'localhost:65535',
  SPIFFE_ENDPOINT_SOCKET: 'unix://' + join(directory, 'unavailable.sock'),
  SPIFFE_ID: 'spiffe://preview.invalid/desktop',
  TENGRI_SPIFFE_ID: 'spiffe://preview.invalid/controller',
})

const app = next({ dev: true, hostname, port, turbopack: true })
await app.prepare()
const render = app.getRequestHandler()
const sampleUser = { ...user, name: 'Local design preview' }
const sampleAgent = { ...readyAgent, displayName: 'Local design preview' }
const unavailable = 'This is a local UI preview. Use the enclosing Tengri chat for workspace actions.'
function json(res, value, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(value))
}

// Keep the initial, read-only desktop usable in the isolated inspector.
// These fixed examples never depend on a request body or workspace files.
const root = { action: 'list-files', path: '/workspace' }
const designSamples = {
  results: {
    'codex-account': { authenticated: true, email: sampleUser.email, plan: 'local' },
    'codex-login-status': { active: false },
    'active-codex-runs': [],
    'workspace-versions': {
      desktopRevision: sampleRevision,
      controllerRevision: sampleRevision,
      assignedGuestSha256: 'c7036db449a2430f'.repeat(4),
      defaultGuestSha256: '290c5f82172845fa'.repeat(4),
      homeBindingSha256: '71d2'.repeat(16),
      runtimeEpoch: readyAgent.runtimeEpoch,
      guestReady: true,
      activeRunPin: false,
    },
    'codex-models': { models: codexModelFixtures, nextCursor: null },
    'list-threads': { threads: examples?.sampleThreads ?? [], nextCursor: null },
    'list-files': examples?.sampleFiles(root) ?? { entries: [], path: root.path },
    'find-preview-apps': { ports: [], snapshot: '', path: '' },
  },
  histories: Object.fromEntries((examples?.sampleThreads ?? []).map(({ id }) => [id, examples.sampleHistory(id)])),
}

async function fixture(req, res, path) {
  if (req.method === 'GET') {
    if (path === '/api/telemetry/config') return json(res, {})
    if (path === '/api/tengri') {
      res.setHeader('X-Tengri-Development-Preview', '1')
      return json(res, {
        authConfigured: true,
        controlPlaneConfigured: true,
        authenticated: true,
        previewGatewayOrigin: 'https://preview.invalid',
        user: sampleUser,
        agents: [sampleAgent],
        designSamples,
      })
    }
    if (path === '/api/tengri/connections' || path === '/api/platform/provider-connections') {
      return json(res, { connections: [], recoveryGeneration: '1' })
    }
    if (['/api/tengri/events', '/api/tengri/files/events', '/api/tengri/runs'].includes(path)) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
      res.write(': local UI preview\n\n')
      const timer = setInterval(() => res.write(': keep-alive\n\n'), 15_000)
      res.once('close', () => clearInterval(timer))
      return
    }
  } else if (
    req.method === 'POST' &&
    (path === '/api/tengri' || path === '/api/tengri/connections' || (examples && path === '/api/tengri/reviews'))
  ) {
    let body = ''
    for await (const chunk of req) {
      if (body.length + chunk.length > 65536) return json(res, { error: unavailable }, 413)
      body += chunk
    }
    const data = JSON.parse(body)
    if (path === '/api/tengri/reviews') return json(res, examples.sampleReview(data))
    if (path === '/api/tengri/connections') {
      if (data.kind === 'reconcile') return json(res, { connections: [], recoveryGeneration: '1' })
      return json(res, { error: unavailable }, 403)
    }
    if (examples && path === '/api/tengri' && data.action === 'resume-thread') {
      const history = examples.sampleHistory(data.threadId)
      if (!history) return json(res, { error: unavailable }, 404)
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' })
      return res.end(history)
    }
    if (examples && path === '/api/tengri') {
      const result = examples.sampleFiles(data) ?? examples.sampleApps(data)
      if (result) return json(res, { result })
    }
    const catalog = {
      ...designSamples.results,
      'list-terminals': { sessions: [] },
      'list-files': { entries: [], path: data.path },
      'search-files': { entries: [], path: data.path },
      'list-threads': data.archived ? { threads: [], nextCursor: null } : designSamples.results['list-threads'],
      'get-app-publications': {
        prepared: null,
        published: [],
        saved: data.saved ? { entries: [], unavailableCount: 0, nextCursor: '' } : undefined,
      },
    }
    if (Object.hasOwn(catalog, data.action)) return json(res, { result: catalog[data.action] })
  }
  return json(res, { error: unavailable }, 403)
}

function localRequest(req) {
  return (
    [hostname + ':' + port, 'localhost:' + port].includes(req.headers.host) &&
    (!req.headers.origin || req.headers.origin === 'http://' + req.headers.host)
  )
}
// Next attaches its own HMR upgrade handler on the first rendered request.
const server = createServer(
  {
    shouldUpgradeCallback: (req) => localRequest(req) && /^\/_next\/(?:webpack-)?hmr(?:\?|$)/.test(req.url),
  },
  (req, res) => {
    if (!localRequest(req)) return json(res, { error: 'Local preview only' }, 403)
    const url = URL.parse(req.url, local)
    if (!url || url.origin !== local) return json(res, { error: 'Invalid preview URL' }, 400)
    const path = url.pathname
    if (examples && req.method === 'GET' && ['/examples', '/examples/review', '/examples/versions'].includes(path)) {
      const thread = path === '/examples/review' ? 'review-basics' : examples.sampleThreads[0].id
      const target = path === '/examples/versions' ? '/#versions' : '/'
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(
        `<!doctype html><title>Tengri local examples</title><script>localStorage.setItem("tengri-thread:${sampleAgent.id}","${thread}");location.replace("${target}")</script>`,
      )
      return
    }
    if (path.startsWith('/api/')) {
      return fixture(req, res, path).catch(() => json(res, { error: 'Invalid preview request' }, 400))
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, { error: unavailable }, 405)
    return render(req, res)
  },
)
server.listen(port, hostname, async () => {
  // Compile the page before reporting a usable address to the app builder.
  try {
    // The first Turbopack compile on a cold workspace can exceed fetch's five-minute header timeout.
    const first = await new Promise((resolve, reject) => {
      get(local, { signal: AbortSignal.timeout(15 * 60_000) }, resolve).on('error', reject)
    })
    const html = await text(first)
    if (first.statusCode !== 200 || !html.includes('<title>Tengri')) throw new Error('Desktop failed to render')
    console.log('Local Tengri design preview ready at ' + local)
  } catch (error) {
    console.error('Could not open the development preview.', error)
    server.close()
    await app.close()
    process.exit(1)
  }
})
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    server.close()
    server.closeAllConnections()
    await app.close()
    process.exit(0)
  })
}
