import { expect, test } from 'bun:test'
import { pagePath, workspaceDestination } from './workspace-tools-model'

test('separates files, local app leases and explicit Chrome navigation', () => {
  for (const address of ['5173/demo', 'http://127.0.0.1:5173/demo', 'localhost:5173/demo']) {
    expect(workspaceDestination(address)).toEqual({ kind: 'app', target: { port: 5173, path: '/demo', fragment: '' } })
  }
  expect(workspaceDestination('example.com/demo')).toEqual({ kind: 'browser', url: 'https://example.com/demo' })
  expect(workspaceDestination('https://example.org/p?q=hello world')).toEqual({
    kind: 'browser',
    url: 'https://example.org/p?q=hello%20world',
  })
  expect(workspaceDestination('/workspace/src/index.ts')).toEqual({ kind: 'file', query: 'index.ts' })
  expect(workspaceDestination('my notes.md')).toEqual({ kind: 'file', query: 'my notes.md' })
  for (const value of [
    '8080',
    'localhost:8443',
    '127.0.0.1:13337',
    'https://localhost:3000',
    'http://127.1:8080',
    'http://[::1]:8443',
    'https://u:p@example.com',
    'file:///tmp/abc',
    'data:image/png;base64,x',
    'javascript:alert(1)',
    '//foo.org',
    'https://ex.com/\r\nfoo',
    'https://user@localhost',
    'http://0:8080',
    'https://example.org/' + '🚀'.repeat(400),
  ])
    expect(workspaceDestination(value)).toEqual({ kind: 'invalid' })
})

test('uses a single visible Markdown file under the workspace', () => {
  expect(pagePath('  Design notes.md ')).toBe('/workspace/Design notes.md')
  expect(pagePath('設計')).toBe('/workspace/設計.md')
  for (const value of ['.md', '', '..', 'foo/../../x', '/home', 'x\\t', 'a\nb', '.tengri-previews', '🦋'.repeat(61)])
    expect(pagePath(value)).toBeNull()
})
