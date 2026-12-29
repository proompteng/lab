import { expect, test } from 'bun:test'
import { rejects } from 'node:assert/strict'
import { buildContentSecurityPolicy } from '@/lib/tengri/security-headers'
import {
  checkDesktop,
  checkOrigin,
  checkRevision,
  desktopPath,
  desktopTarget,
  requireWorkspaceChecks,
  terminalFixtureOrigin,
} from './workspace-check.fixture'

const sha = 'a'.repeat(40)

test('the intercepted review terminal matches the released desktop connection policy', () => {
  const policy = buildContentSecurityPolicy({ development: false })
  const connections = policy
    .split('; ')
    .find((directive) => directive.startsWith('connect-src '))
    ?.split(' ')
  const origin = terminalFixtureOrigin(checkOrigin)
  expect(origin).toBe('wss://tengri.proompteng.ai')
  expect(connections).toContain(origin)
  expect(connections).not.toContain(terminalFixtureOrigin('http://127.0.0.1:4173'))
})

test('missing, skipped, failing and duplicate scenarios cannot produce a passing release check', () => {
  const specs = ['login', 'timeout', 'restore', 'image', 'publish', 'review'].map((name) => ({
    tags: ['workspace-' + name],
    tests: [{ results: [{ status: 'passed' }] }],
  }))
  const report = { suites: [{ specs }] }
  expect(() => requireWorkspaceChecks(report)).not.toThrow()
  expect(() => requireWorkspaceChecks({ specs: specs.slice(1) })).toThrow('workspace-login')
  expect(() => requireWorkspaceChecks({ specs: [...specs, specs[0]] })).toThrow('workspace-login')
  specs[0].tests[0].results[0].status = 'skipped'
  expect(() => requireWorkspaceChecks(report)).toThrow('workspace-login')
  specs[0].tests[0].results[0].status = 'failed'
  expect(() => requireWorkspaceChecks(report)).toThrow('workspace-login')
})

test('pins the check to a local preview or one full public revision', () => {
  expect(desktopTarget().origin).toBe('http://127.0.0.1:4173')
  expect(desktopTarget('4174').origin).toBe('http://127.0.0.1:4174')
  expect(desktopTarget(undefined, sha)).toEqual({ origin: 'https://proompteng.ai', release: sha })
  expect(() => desktopTarget('4173', sha)).toThrow()
  for (const port of ['8080', '13337', '13338', '13339', '8443', '0', '65536', '4e3', 'http://example.org']) {
    expect(() => desktopTarget(port)).toThrow()
  }
  for (const revision of ['', 'main', 'a'.repeat(39), 'https://example.org', sha + '/']) {
    expect(() => desktopTarget(undefined, revision)).toThrow()
  }
})

test('a missing, mismatched or duplicate revision fails the check, in either attribute order', () => {
  const marker = '<meta name="tengri-desktop-revision" content="' + sha + '"/>'
  expect(() => checkRevision(marker, sha)).not.toThrow()
  expect(() => checkRevision('<meta content="' + sha + '" name="tengri-desktop-revision">', sha)).not.toThrow()
  expect(() => checkRevision(marker, 'c'.repeat(40))).toThrow()
  expect(() => checkRevision(marker + marker, sha)).toThrow()
  expect(() => checkRevision('<title>' + sha + '</title>', sha)).toThrow()
})

test('no credentials, API calls, external URLs, redirects or writes can ride along with an asset', () => {
  const path = '/_next/static/chunks/%5Bturbopack%5D.js'
  const icon = '/_next/image?url=%2Ftengri%2Ficons%2Fcode.png&w=96&q=75'
  for (const asset of ['/', path, '/tengri/wallpaper.webp', '/tengri/icons/chrome.png', icon]) {
    expect(desktopPath('GET', checkOrigin + asset)).toBe(asset)
    expect(desktopPath('POST', checkOrigin + asset)).toBeNull()
  }
  expect(desktopPath('GET', checkOrigin + path + '?private=true')).toBe(path)
  expect(desktopPath('GET', checkOrigin + icon + '&private=true')).toBe(icon)
  for (const url of [
    'https://proompteng.ai/',
    'https://a:b@workspace.invalid/',
    'https://workspace.invalid.other.test/',
    checkOrigin + '/api/tengri',
    checkOrigin + '/_next/static/../../api/tengri',
    checkOrigin + '/_next/static/%2e%2e%2f%2e%2e%2fapi',
    checkOrigin + '/_next/static/%252e%252e%252fapi',
    checkOrigin + '/_next/static/%zz',
    checkOrigin + '/_next/image?url=https://example.org&w=96&q=75',
  ])
    expect(desktopPath('GET', url)).toBeNull()
})

test('requires the preview header and never follows a redirect from the preview', async () => {
  let marked = false
  const seen: string[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname
      seen.push(path)
      if (path === '/api/tengri')
        return new Response('fixture', { headers: marked ? { 'x-tengri-development-preview': '1' } : {} })
      return Response.redirect(new URL('/redirect', request.url))
    },
  })
  try {
    const target = desktopTarget(String(server.port))
    await rejects(checkDesktop(target), /dev:preview/)
    marked = true
    await rejects(checkDesktop(target))
    expect(seen).toEqual(['/api/tengri', '/api/tengri', '/'])
  } finally {
    await server.stop(true)
  }
})
