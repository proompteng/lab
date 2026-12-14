import { z } from 'zod'
import { createFileRoute, type AgentsServerRouteArgs } from '../../server/server-route'
import { createPostgresMemoriesStore } from '../../server/memory-notes-store'
import { runnerErrorMessage } from '../../runner-redact'

const input = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('reflect'),
    repository: z.string().min(1).max(200),
    query: z.string().trim().min(1).max(2000),
  }),
  z.object({
    action: z.literal('page'),
    repository: z.string().min(1).max(200),
    name: z.string().min(1).max(100).optional(),
    query: z.string().trim().min(1).max(2000).optional(),
    refresh: z.boolean().optional(),
  }),
])

export const Route = createFileRoute('/v1/memory-knowledge')({
  server: {
    handlers: {
      POST: async ({ request }: AgentsServerRouteArgs) => {
        const body = input.safeParse(await request.json().catch(() => null))
        if (!body.success) return Response.json({ error: 'Invalid knowledge request.' }, { status: 400 })
        const store = createPostgresMemoriesStore()
        try {
          const { action, ...args } = body.data
          const result =
            action === 'reflect'
              ? await store.reflect!({ repository: args.repository, query: args.query! }, request.signal)
              : await store.knowledgePages!(args, request.signal)
          return Response.json({ ok: true, ...result })
        } catch (error) {
          console.error(
            JSON.stringify({
              event: 'knowledge_request_failed',
              action: body.data.action,
              errorType: error instanceof Error ? error.name : typeof error,
              error: runnerErrorMessage(error).slice(0, 1000),
              signalAborted: request.signal.aborted,
              ...(request.signal.aborted
                ? { signalReason: runnerErrorMessage(request.signal.reason).slice(0, 1000) }
                : {}),
            }),
          )
          return Response.json(
            { ok: false, error: 'Current source evidence or the knowledge service is unavailable.' },
            { status: 503 },
          )
        } finally {
          await store.close()
        }
      },
    },
  },
})
