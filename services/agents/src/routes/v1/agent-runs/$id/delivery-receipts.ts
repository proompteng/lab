import { createFileRoute, type AgentsServerRouteArgs } from '../../../../server/server-route'
import {
  getAgentRunDeliveryReceiptsHandler,
  type DeliveryReceiptsReadDependencies,
} from '../../../../server/v1/delivery-receipts'

export type { DeliveryReceiptsReadDependencies } from '../../../../server/v1/delivery-receipts'

export const Route = createFileRoute('/v1/agent-runs/$id/delivery-receipts')({
  server: {
    handlers: {
      GET: async ({ params, request }: AgentsServerRouteArgs) => getAgentRunDeliveryReceiptsHandler(params.id, request),
    },
  },
})

export const getDeliveryReceiptsHandler = (id: string, request: Request, deps: DeliveryReceiptsReadDependencies = {}) =>
  getAgentRunDeliveryReceiptsHandler(id, request, deps)
