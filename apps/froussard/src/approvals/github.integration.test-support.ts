import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { Schema } from 'effect'
import { approvalBody } from './contracts'

type Review = { id: number; state: string; commit_id: string; body: string; user: { login: string }; html_url: string }
type Comment = { id: number; body: string; user: { login: string }; issue_url: string; html_url: string }
const ReviewSchema = Schema.Struct({
  commit_id: Schema.String,
  body: Schema.String,
})
const CommentBodySchema = Schema.Struct({
  body: Schema.String,
})

export const startGithubFixture = async () => {
  let origin = ''
  const state = {
    head: 'a'.repeat(40),
    base: 'c'.repeat(40),
    path: 'services/bayn/src/execution/coordinator.ts',
    patch: '@@ -0,0 +1 @@\n+export const count = 1',
    assets: [] as string[],
    assessments: [] as string[],
    confirmations: 0,
    compareCount: 0,
    model: async (_role: string): Promise<unknown> => ({ risk: 'medium', findings: [] }),
    feedback: [] as string[],
    feedbackPosts: 0,
    feedbackEdits: 0,
    advisoryFailures: 0,
    changedFiles: 1,
    ci: 'success',
    checkSuiteId: undefined as number | undefined,
    checkRuns: null as Array<{
      name: string
      status: string
      conclusion: string | null
      check_suite?: { id: number }
    }> | null,
    workflowRuns: [] as Array<{
      check_suite_id: number
      workflow_id: number
      run_number: number
      event: string
      head_branch: string | null
    }>,
    draft: false,
    merged: false,
    actor: 'tuslagch',
    codeReviewReady: true,
    thumbsUp: true,
    unresolved: false,
    hideSubmittedLists: true,
    requestCount: 0,
    restRequestCount: 0,
    graphqlReads: 0,
    pullReads: 0,
    checkRunReads: 0,
    workflowRunReads: 0,
    statusReads: 0,
    reactionReads: 0,
    failNextPullStatus: null as number | null,
    approvalPosts: 0,
    draftPosts: 0,
    reviews: new Map<number, Review>(),
    comments: new Map<number, Comment>(),
    beforePullRead: async () => {},
    beforeCheckRunsRead: async () => {},
    afterDraft: async () => {},
    afterSubmit: async () => {},
    afterFeedback: async () => {},
  }
  const errors: string[] = []
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    state.requestCount++
    const url = new URL(request.url ?? '/', 'http://github.test')
    const path = url.pathname
    const send = (value: unknown, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(JSON.stringify(value))
    }
    if (path === '/v1/chat/completions') {
      if (request.headers.authorization) throw new Error('Credentials reached the reviewer')
      const parts: Buffer[] = []
      for await (const chunk of request) parts.push(Buffer.from(chunk))
      const payload = JSON.parse(Buffer.concat(parts).toString())
      const role = payload.response_format.json_schema.name
      let verdict: unknown
      if (role === 'verify') {
        state.confirmations++
        verdict = { confirmed: [1] }
      } else {
        state.assessments.push(role)
        verdict = await state.model(role)
      }
      if (verdict === null) return send({}, 503)
      return send({
        model: payload.model,
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(verdict) } }],
      })
    }
    if (path === '/graphql') {
      state.graphqlReads++
      return send({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: state.unresolved
                  ? [
                      {
                        isResolved: false,
                        comments: {
                          nodes: [
                            { body: 'Fix this', url: 'http://github.test/thread', author: { login: 'reviewer' } },
                          ],
                        },
                      },
                    ]
                  : [],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        },
      })
    }
    state.restRequestCount++
    if (path.includes('/compare/')) {
      state.compareCount++
      if (!path.endsWith(`/compare/${state.base}...${state.head}`)) throw new Error('Wrong comparison')
      return send({
        base_commit: { sha: state.base },
        files: [
          {
            filename: state.path,
            status: 'added',
            additions: 1,
            deletions: 0,
            patch: state.patch,
          },
          ...state.assets.map((filename) => ({ filename, status: 'modified', additions: 0, deletions: 0 })),
        ],
      })
    }
    if (path === '/user') return send({ login: state.actor })
    if (/\/pulls\/\d+$/.test(path)) {
      state.pullReads++
      await state.beforePullRead()
      if (state.failNextPullStatus !== null) {
        const status = state.failNextPullStatus
        state.failNextPullStatus = null
        return send({ message: 'Temporary pull error' }, status)
      }
      return send({
        number: Number(path.split('/').at(-1)),
        title: 'Change',
        body: '',
        html_url: 'http://github.test/pull',
        draft: state.draft,
        merged: state.merged,
        state: state.merged ? 'closed' : 'open',
        user: { login: 'gregkonush' },
        head: { ref: 'feature', sha: state.head },
        base: { ref: 'main', sha: state.base },
        mergeable_state: 'clean',
        additions: 1,
        deletions: 0,
        changed_files: state.changedFiles,
      })
    }
    if (path.endsWith('/reactions')) {
      state.reactionReads++
      return send(state.thumbsUp ? [{ id: 1, content: '+1', user: { login: 'chatgpt-codex-connector[bot]' } }] : [])
    }
    const issueComments = /^(\/repos\/[^/]+\/[^/]+\/issues\/\d+)\/comments$/.exec(path)
    if (issueComments?.[1]) {
      const issueUrl = `${origin}${issueComments[1]}`
      if (request.method === 'GET') {
        const page = Number(url.searchParams.get('page') ?? '1')
        const perPage = Number(url.searchParams.get('per_page') ?? '100')
        const all: Comment[] = [
          {
            id: 1,
            user: { login: 'chatgpt-codex-connector[bot]' },
            body: `<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha: state.head, status: state.codeReviewReady ? 'completed' : 'pending', has_unresolved_findings: false } })} -->`,
            issue_url: issueUrl,
            html_url: `${origin}/issue-comments/1`,
          },
          ...[...state.comments.values()].filter((comment) => comment.issue_url === issueUrl),
        ]
        const start = (page - 1) * perPage
        return send(all.slice(start, start + perPage))
      }
      if (request.method === 'POST') {
        if (state.advisoryFailures > 0) {
          state.advisoryFailures--
          return send({ message: 'not available' }, 503)
        }
        const parts: Buffer[] = []
        for await (const part of request) parts.push(Buffer.isBuffer(part) ? part : Buffer.from(String(part)))
        const data = Schema.decodeUnknownSync(CommentBodySchema, { onExcessProperty: 'error' })(
          JSON.parse(Buffer.concat(parts).toString()),
        )
        state.feedbackPosts++
        state.feedback.push(data.body)
        const id = 1000 + state.feedbackPosts
        const comment: Comment = {
          id,
          body: data.body,
          user: { login: state.actor },
          issue_url: issueUrl,
          html_url: `${origin}/issue-comments/${id}`,
        }
        state.comments.set(id, comment)
        await state.afterFeedback()
        return send(comment, 201)
      }
    }
    const exactComment = /^\/repos\/[^/]+\/[^/]+\/issues\/comments\/(\d+)$/.exec(path)
    if (exactComment?.[1] && request.method === 'PATCH') {
      const id = Number(exactComment[1])
      if (id === 1) throw new Error('Attempted to edit another bot comment')
      const comment = state.comments.get(id)
      if (!comment) return send({ message: 'Not found' }, 404)
      if (state.advisoryFailures > 0) {
        state.advisoryFailures--
        return send({ message: 'not available' }, 503)
      }
      const parts: Buffer[] = []
      for await (const part of request) parts.push(Buffer.isBuffer(part) ? part : Buffer.from(String(part)))
      const edit = Schema.decodeUnknownSync(CommentBodySchema, { onExcessProperty: 'error' })(
        JSON.parse(Buffer.concat(parts).toString()),
      )
      comment.body = edit.body
      state.feedback[id - 1001] = edit.body
      state.feedbackEdits++
      await state.afterFeedback()
      return send(comment)
    }
    if (path.endsWith('/check-runs')) {
      state.checkRunReads++
      const runs = state.checkRuns ?? [
        {
          name: 'CI',
          status: state.ci === 'queued' || state.ci === 'in_progress' ? state.ci : 'completed',
          conclusion: state.ci === 'queued' || state.ci === 'in_progress' ? null : state.ci,
          ...(state.checkSuiteId !== undefined ? { check_suite: { id: state.checkSuiteId } } : {}),
        },
      ]
      await state.beforeCheckRunsRead()
      return send({ check_runs: runs })
    }
    if (path.endsWith('/status')) {
      state.statusReads++
      return send({ state: 'success', statuses: [] })
    }
    if (path.endsWith('/actions/runs')) {
      state.workflowRunReads++
      return send({ workflow_runs: state.workflowRuns })
    }
    if (path.endsWith('/reviews') && request.method === 'GET')
      return send(
        state.hideSubmittedLists && [...state.reviews.values()].some((review) => review.state === 'APPROVED')
          ? [...state.reviews.values()].filter((review) => review.state !== 'APPROVED')
          : [...state.reviews.values()],
      )
    const exact = /\/reviews\/(\d+)(\/events)?$/.exec(path)
    if (exact?.[1]) {
      const review = state.reviews.get(Number(exact[1]))
      if (!review) return send({ message: 'Not found' }, 404)
      if (request.method === 'GET') return send(review)
      if (request.method === 'DELETE' && review.state === 'PENDING') {
        state.reviews.delete(review.id)
        return send({})
      }
      if (request.method === 'POST' && exact[2]) {
        state.approvalPosts++
        if (review.state !== 'PENDING') return send({ message: 'Not pending' }, 422)
        review.state = 'APPROVED'
        await state.afterSubmit()
        return send(review)
      }
    }
    if (path.endsWith('/reviews') && request.method === 'POST') {
      if ([...state.reviews.values()].some((review) => review.state === 'PENDING'))
        return send({ message: 'Pending review exists' }, 422)
      const parts: Buffer[] = []
      for await (const part of request) parts.push(Buffer.isBuffer(part) ? part : Buffer.from(String(part)))
      const data = Schema.decodeUnknownSync(ReviewSchema, { onExcessProperty: 'error' })(
        JSON.parse(Buffer.concat(parts).toString()),
      )
      if (data.body !== approvalBody(data.commit_id)) return send({ message: 'Invalid automation body' }, 422)
      state.draftPosts++
      const review = {
        id: state.draftPosts,
        state: 'PENDING',
        commit_id: data.commit_id,
        body: data.body,
        user: { login: 'tuslagch' },
        html_url: `http://github.test/reviews/${state.draftPosts}`,
      }
      state.reviews.set(review.id, review)
      await state.afterDraft()
      return send(review)
    }
    errors.push(`${request.method} ${path}`)
    send({ message: 'Unhandled fixture request', path }, 500)
  }
  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      errors.push(String(error))
      if (!response.headersSent) response.writeHead(500)
      response.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Missing GitHub fixture port')
  origin = `http://127.0.0.1:${address.port}`
  return {
    state,
    errors,
    origin,
    stop: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
