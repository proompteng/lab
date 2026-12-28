import { observeRequest } from '@/lib/observability/server'
import {
  noStoreHeaders,
  readPlatformJsonBody,
  requireSameOrigin,
  requirePlatformIdentity,
  platformRouteError,
} from '@/lib/platform/http'
import { reviewReads } from '@/lib/tengri/review-api'
import { publicReview } from '@/lib/tengri/public-review'

export const dynamic = 'force-dynamic'

export async function POST(request: Request) {
  return observeRequest(request, 'tengri/reviews.read', async () => {
    try {
      requireSameOrigin(request)
      const identity = await requirePlatformIdentity(request)
      const actions = reviewReads.safeParse(
        await readPlatformJsonBody(request, { subject: identity.subject, maxBytes: 2048 }),
      )
      if (!actions.success)
        return Response.json({ error: 'Choose a GitHub pull request.' }, { status: 400, headers: noStoreHeaders() })
      const results = await Promise.all(actions.data.map((read) => publicReview(read, request.signal)))
      return Response.json(results, { headers: noStoreHeaders() })
    } catch (error) {
      return platformRouteError(error)
    }
  })
}
