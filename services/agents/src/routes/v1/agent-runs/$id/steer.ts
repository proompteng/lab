import { createFileRoute } from '../../../../server/server-route'
import { steeringHandlers } from '../../../../server/v1/steering'

export const Route = createFileRoute('/v1/agent-runs/$id/steer')({
  server: { handlers: { POST: ({ request, params }) => steeringHandlers().steer(request, params.id) } },
})
