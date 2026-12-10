import { createFileRoute } from '../../../../server/server-route'
import { steeringHandlers } from '../../../../server/v1/steering'

export const Route = createFileRoute('/v1/agent-runs/$id/steering')({
  server: { handlers: { GET: ({ request, params }) => steeringHandlers().get(request, params.id) } },
})
