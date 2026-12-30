import { expect, test } from 'bun:test'
import { reviewEndpoint, type ReviewPart } from '@/lib/tengri/review-api'
import { cliInput, githubCommand, ReviewExchange, type GitHubCall } from './cli-protocol'
import { feedbackCall, type Feedback } from './client'
import { fixture, headSha, pr } from './sample.fixture'

const bytes = (s: string) => new TextEncoder().encode(s)
const endpoint = reviewEndpoint({ pr, part: 'pull' })
test('terminal framing waits for the right viewer, handles partial UTF-8 and never forwards shell prompts', () => {
  const sent: string[] = []
  const exchange = new ReviewExchange('123', [{ endpoint }, { endpoint: 'user' }], (s) => sent.push(s))
  expect(exchange.receive(bytes('shell prompt\r\n\x1eread'))).toBeUndefined()
  expect(sent).toBeEmpty()
  exchange.receive(bytes('y\x1f'))
  expect(sent).toEqual(['123\n'])
  exchange.receive(bytes('\x1econnected\x1f'))
  expect(sent[1]).toBe('GET repos/studio/sunrise/pulls/42 - - -\nGET user - - -\ndone\n')
  const payload = bytes('{"title":"☀️ Sunrise \\u001eok\\u001f"}\x1eok\x1f{"message":"Unavailable"}\x1efailed\x1f')
  for (const byte of payload.slice(0, -1)) expect(exchange.receive(Uint8Array.of(byte))).toBeUndefined()
  expect(exchange.receive(payload.slice(-1))).toEqual([
    { data: { title: '☀️ Sunrise \x1eok\x1f' } },
    { error: 'GitHub declined the request. Unavailable' },
  ])
})
test('a different GitHub user receives no repository or comment data', () => {
  const sent: string[] = []
  const exchange = new ReviewExchange('123', [{ endpoint }], (s) => sent.push(s))
  expect(() => exchange.receive(bytes('\x1eready\x1f\x1eaccount\x1f'))).toThrow(
    'signed in to a different GitHub account',
  )
  expect(sent).toEqual(['123\n'])
  expect(() => new ReviewExchange('account', [{ endpoint }], () => {})).toThrow('Sign in')
})
test('writes are single, revision-bound, encoded data with no interpolated shell text', () => {
  const { pull } = fixture()
  const body = 'Fix "width".\nUse `view`. 🍪\n"\'\r\n\x1eok\x1f'
  const review = feedbackCall(pr, pull, { kind: 'review', body, decision: 'REQUEST_CHANGES' })
  const [line, end] = cliInput([review]).split('\n')
  const [method, path, base, sha, content] = line.split(' ')
  expect(end).toBe('done')
  expect([method, path, base, sha]).toEqual(['POST', endpoint + '/reviews', endpoint, headSha])
  expect(JSON.parse(Buffer.from(content, 'base64').toString())).toEqual({
    event: 'REQUEST_CHANGES',
    commit_id: headSha,
    body,
  })
  expect(githubCommand).not.toContain('studio/sunrise')
  expect(githubCommand).not.toContain('width')
  expect(line).not.toContain('width')
  expect(() => cliInput([review, review])).toThrow('request')
  expect(() => cliInput([{ ...review, revision: undefined }])).toThrow('resource')
  expect(() => cliInput([{ ...review, revision: { endpoint, sha: 'HEAD' } }])).toThrow('resource')
  expect(() => cliInput([{ ...review, body: { body: 'a'.repeat(33000) } }])).toThrow('Shorten')
  const exchange = new ReviewExchange('123', [review], () => {})
  expect(() => exchange.receive(bytes('\x1eready\x1f\x1econnected\x1f\x1estale\x1f'))).toThrow('New commits arrived')
})
test('the CLI preserves a full 32 KiB UTF-8 payload and rejects one extra byte', () => {
  const { pull } = fixture()
  const comment = (body: string) => feedbackCall(pr, pull, { kind: 'comment', body })
  const prefix = '改善案\n🍪'.repeat(2000)
  const space = 32_768 - bytes(JSON.stringify(comment(prefix).body)).byteLength
  const full = prefix + 'a'.repeat(space)
  const input = cliInput([comment(full)])
  const [line, done, end] = input.split('\n')
  expect([done, end]).toEqual(['done', ''])
  const decoded = Buffer.from(line.split(' ')[4], 'base64')
  expect(decoded.byteLength).toBe(32_768)
  expect(JSON.parse(decoded.toString('utf8'))).toEqual({ body: full })
  expect(() => cliInput([comment(full + 'a')])).toThrow('Shorten')
})
test('only allow explicit, typed review endpoints and methods', () => {
  for (const resource of [
    'https://api.github.com/user',
    'user/repos',
    endpoint + '/merge',
    endpoint + '\nGET user',
    'repos/studio/../pulls/42',
    endpoint + '/files?per_page=200&page=1',
    endpoint + '/files?per_page=100&page=0',
    endpoint + '/comments?state=open&sort=updated&per_page=100&page=2',
    endpoint + '/comments?per_page=100&page=31',
  ]) {
    expect(() => cliInput([{ endpoint: resource }])).toThrow('resource')
  }
  for (const method of ['DELETE', 'POST'] as const) expect(() => cliInput([{ endpoint, method }])).toThrow('resource')
  for (const part of Object.keys(fixture()) as ReviewPart[]) {
    const endpoint = reviewEndpoint({ pr, part, sha: headSha, page: 30 })
    expect(cliInput([{ endpoint }])).toStartWith('GET ' + endpoint)
  }
  const examples: Feedback[] = [
    { kind: 'label', remove: false, label: 'UI' },
    { kind: 'label', remove: true, label: "that's a label~" },
    { kind: 'reply', body: 'Yes', id: 56 },
    { kind: 'comment', body: 'Done' },
    { kind: 'inline', body: 'Yes', side: 'RIGHT', line: 2, path: 'test.js' },
    { kind: 'reaction', reaction: 'heart', target: 'issue' },
    { kind: 'reaction', reaction: 'eyes', target: 'inline', id: 123 },
    { kind: 'reaction', reaction: '+1', target: 'comment', id: 567 },
  ]
  for (const example of examples) {
    const call: GitHubCall = feedbackCall(pr, fixture().pull, example)
    expect(cliInput([call])).toStartWith(call.method + ' ' + call.endpoint)
  }
})
