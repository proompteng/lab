import { observeRequest } from '@/lib/observability/server'
import { noStoreHeaders, requireSameOriginGet, requirePlatformIdentity, platformRouteError } from '@/lib/platform/http'
import { isDownloadPath } from '@/lib/tengri/artifact-path'
import { artifactResponse } from '@/lib/tengri/artifact-transfer'
import { readDownload, statFile } from '@/lib/tengri/grpc'

export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  return observeRequest(request, 'tengri/artifacts.get', async () => {
    try {
      requireSameOriginGet(request)
      const identity = await requirePlatformIdentity(request)
      const url = new URL(request.url)
      const agentId = url.searchParams.get('agentId') ?? ''
      const path = url.searchParams.get('path') ?? ''
      if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(agentId) || !isDownloadPath(path)) {
        return Response.json({ error: 'Choose a file in Downloads.' }, { status: 400, headers: noStoreHeaders() })
      }
      const file = await statFile(identity, agentId, path, request.signal)
      if (file.path !== path || file.directory || !Number.isSafeInteger(file.size) || file.size < 0) {
        return Response.json({ error: 'File unavailable.' }, { status: 404, headers: noStoreHeaders() })
      }
      return await artifactResponse(request, path, file.size, (range, signal) =>
        readDownload(identity, agentId, path, range, signal),
      )
    } catch (error) {
      return platformRouteError(error)
    }
  })
}
