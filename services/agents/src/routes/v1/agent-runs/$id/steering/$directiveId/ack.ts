import { createFileRoute } from '../../../../../../server/server-route'
import { steeringHandlers } from '../../../../../../server/v1/steering'

export const Route = createFileRoute('/v1/agent-runs/$id/steering/$directiveId/ack')({
  server: {
    handlers: { POST: ({ request, params }) => steeringHandlers().ack(request, params.id, params.directiveId) },
  },
})
