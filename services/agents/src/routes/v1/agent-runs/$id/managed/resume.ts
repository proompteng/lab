import { createFileRoute } from '../../../../../server/server-route'
import { managedExecutionHandlers } from '../../../../../server/v1/managed-execution'

export const Route = createFileRoute('/v1/agent-runs/$id/managed/resume')({
  server: { handlers: { POST: ({ request, params }) => managedExecutionHandlers().resume(request, params.id) } },
})
