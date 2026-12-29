import { expect, test, type Page } from '@playwright/test'
import { mockTengri, composerInput, desktopWindow, exactButton, terminalOrigin } from '../tengri-desktop.fixture'
import { reviewEndpoint, type ReviewPart } from '@/lib/tengri/review-api'
import { fixture, pr, headSha, fileSha } from './sample.fixture'

type Mutation = { method: string; endpoint: string; body: unknown }
async function connected(page: Page) {
  const mock = await mockTengri(page, { userId: '12345' })
  const data = fixture()
  const reads = new Map<string, unknown>()
  const mutations: Mutation[] = []
  const searches: string[] = []
  const control = { stale: false, wrongUser: false }
  for (const key of Object.keys(data)) {
    const part = key as ReviewPart
    reads.set(reviewEndpoint({ pr, part, sha: part === 'blob' ? fileSha : headSha }), data[part])
  }
  reads.set('user', { id: 12345, login: 'viewer' })
  // Real ticket, ready, frame, and byte framing code, with a simulated
  // workspace. Never run shell commands or send a live GitHub request.
  await page.routeWebSocket(terminalOrigin + '/**', (socket) => {
    let seq = 0,
      input = ''
    const send = (message: string) => {
      const header = Buffer.alloc(5)
      header[0] = 1
      header.writeUInt32BE(++seq, 1)
      socket.send(Buffer.concat([header, Buffer.from(message)]))
    }
    socket.onMessage((message) => {
      if (typeof message === 'string') {
        socket.send(JSON.stringify({ type: 'ready', token: 'terminal-resume-0001', bufferStart: 0, bufferEnd: 0 }))
        return
      }
      const frame = message.toString('utf8')
      if (frame.startsWith('exec timeout')) {
        expect(frame).not.toContain('studio/sunrise')
        send('\x1eready\x1f')
        return
      }
      if (frame === '12345\n') {
        send(control.wrongUser ? '\x1eaccount\x1f' : '\x1econnected\x1f')
        return
      }
      input += frame
      if (!input.endsWith('done\n')) return
      for (const line of input.split('\n')) {
        if (line === 'done') return
        const [method, endpoint, base, sha, payload] = line.split(' ')
        if (base !== '-') {
          expect(base).toBe('repos/studio/sunrise/pulls/42')
          expect(sha).toBe(headSha)
          if (control.stale) {
            send('\x1estale\x1f')
            return
          }
        }
        let result: unknown
        if (method !== 'GET') {
          const body: unknown = payload === '-' ? null : JSON.parse(Buffer.from(payload, 'base64').toString('utf8'))
          mutations.push({ method, endpoint, body })
          result = {}
        } else if (endpoint.startsWith('search/issues?')) {
          searches.push(decodeURIComponent(endpoint))
          result = {
            total_count: 1,
            incomplete_results: false,
            items: [{ ...data.pull, html_url: 'https://github.com/studio/sunrise/pull/42' }],
          }
        } else {
          expect(reads.has(endpoint), endpoint).toBe(true)
          result = reads.get(endpoint)
        }
        send(JSON.stringify(result) + '\x1eok\x1f')
      }
    })
  })
  await page.route('**/api/tengri/reviews', (route) =>
    route.fulfill({
      json: (route.request().postDataJSON() as { part: ReviewPart }[]).map((q) => ({ data: data[q.part] })),
    }),
  )
  await page.goto('/')
  const win = desktopWindow(page, 'Tengri')
  await expect(composerInput(win)).toBeEditable()
  await exactButton(win, 'Code review').click()
  const panel = win.getByRole('region', { name: 'Code review panel' })
  const connect = async () => {
    await exactButton(panel, 'Connect workspace GitHub').click()
    await exactButton(page.getByRole('dialog', { name: 'Connect workspace GitHub' }), 'Use workspace GitHub').click()
  }
  return { mock, control, mutations, searches, panel, win, connect }
}

test('matching CLI identity gates inbox filters, review decisions, stale head and explicit GitHub posts @workspace-review', async ({
  page,
}) => {
  const { control, mutations, searches, panel, mock, win, connect } = await connected(page)
  await connect()
  await expect(panel.getByText('Keep the horizon level')).toBeVisible()
  await exactButton(panel, 'Assigned to my team').click()
  await expect.poll(() => searches.length).toBe(2)
  await exactButton(panel, 'Authored by me').click()
  await expect.poll(() => searches.length).toBe(3)
  expect(searches[0]).toContain('user-review-requested:viewer')
  expect(searches[1]).toContain('team-review-requested-user:viewer')
  expect(searches[2]).toContain('author:viewer')
  await panel.getByText('Keep the horizon level').click()
  await exactButton(win, 'Expand preview').click()
  await expect(panel.getByText('Ready for another look')).toBeVisible()
  await exactButton(panel, 'Submit review').click()
  const dialog = page.getByRole('dialog', { name: 'Submit review' })
  await dialog.getByRole('radio', { name: 'Request changes' }).check()
  await dialog.getByRole('textbox').fill('Keep the original aspect ratio.')
  const submit = exactButton(dialog, 'Submit request changes on GitHub')
  expect(mutations).toHaveLength(0)
  control.stale = true
  await submit.click()
  await expect(dialog.getByRole('alert')).toContainText('New commits arrived')
  expect(mutations).toHaveLength(0)
  await expect(dialog.getByRole('textbox')).toHaveValue('Keep the original aspect ratio.')
  await exactButton(dialog, 'Cancel').click()
  control.stale = false
  await exactButton(panel, 'Pull request options').click()
  await page.getByRole('menuitem', { name: 'Refresh pull request' }).click()
  await exactButton(panel, 'Submit review').click()
  await dialog.getByRole('radio', { name: 'Approve' }).check()
  await exactButton(dialog, 'Submit approve on GitHub').click()
  await expect(dialog).toBeHidden()
  expect(mutations).toEqual([
    {
      method: 'POST',
      endpoint: 'repos/studio/sunrise/pulls/42/reviews',
      body: { commit_id: headSha, event: 'APPROVE', body: '' },
    },
  ])
  await exactButton(panel, 'Diff').click()
  await exactButton(panel, 'Comment on src/view.ts old line 4').click()
  const line = panel.getByPlaceholder('Comment on line 4')
  await line.fill('Line one\nLine two — keep `width`.')
  await line.press('Control+Enter')
  await expect(line).toHaveCount(0)
  expect(mutations[1]).toMatchObject({
    method: 'POST',
    endpoint: 'repos/studio/sunrise/pulls/42/comments',
    body: {
      commit_id: headSha,
      side: 'LEFT',
      path: 'src/view.ts',
      line: 4,
      body: 'Line one\nLine two — keep `width`.',
    },
  })
  await exactButton(panel, 'Pull request options').click()
  await page.getByRole('menuitem', { name: 'Disconnect @viewer' }).click()
  await expect(exactButton(panel, 'Connect workspace GitHub')).toBeVisible()
  expect(mutations).toHaveLength(2)
  await expect.poll(() => mock.calls('terminate-terminal').length).toBe(mock.calls('create-terminal').length)
})

test('a reply stays in sync in both views and clears in both after posting', async ({ page }) => {
  const { mutations, panel, win, connect } = await connected(page)
  await connect()
  await panel.getByText('Keep the horizon level').click()
  await exactButton(win, 'Expand preview').click()
  const thread = panel.locator('[data-note="301"]:visible')
  const reply = thread.getByRole('textbox', { name: 'Reply to this thread' })
  await exactButton(thread, 'Reply').click()
  await reply.fill('First draft')
  await exactButton(panel, 'Diff').click()
  await exactButton(thread, 'Reply').click()
  await expect(reply).toHaveValue('First draft')
  await reply.fill('Ready to send')
  await exactButton(panel, 'Overview').click()
  await expect(reply).toHaveValue('Ready to send')
  await exactButton(thread, 'Post comment on GitHub').click()
  await expect(exactButton(thread, 'Reply')).toBeVisible()
  await exactButton(panel, 'Diff').click()
  await expect(reply).toHaveValue('')
  await expect(exactButton(thread, 'Post comment on GitHub')).toBeDisabled()
  expect(mutations).toEqual([
    { method: 'POST', endpoint: 'repos/studio/sunrise/pulls/42/comments/301/replies', body: { body: 'Ready to send' } },
  ])
})

test('connecting via a public comment preserves text, never auto-posts and declines a different account', async ({
  page,
}) => {
  const { control, mutations, panel, searches } = await connected(page)
  const input = panel.getByRole('textbox', { name: 'Open a pull request' })
  await input.fill('studio/sunrise#42')
  await input.press('Enter')
  const draft = panel.getByPlaceholder('Leave a comment')
  await draft.fill('Is it ready?')
  const send = exactButton(panel, 'Post comment on GitHub')
  await send.click()
  const dialog = page.getByRole('dialog', { name: 'Connect workspace GitHub' })
  control.wrongUser = true
  await exactButton(dialog, 'Use workspace GitHub').click()
  await expect(dialog.getByRole('alert')).toContainText('must match your Tengri sign-in')
  expect(searches).toHaveLength(0)
  control.wrongUser = false
  await exactButton(dialog, 'Use workspace GitHub').click()
  await expect(dialog).toBeHidden()
  await expect(send).toBeEnabled()
  await expect(draft).toHaveValue('Is it ready?')
  expect(mutations).toHaveLength(0)
  await send.click()
  await expect(draft).toHaveValue('')
  expect(mutations).toEqual([
    { method: 'POST', endpoint: 'repos/studio/sunrise/issues/42/comments', body: { body: 'Is it ready?' } },
  ])
})
