import { toJson } from '@bufbuild/protobuf'
import { z } from 'zod'
import { requireAdminIdentity } from '@/lib/platform/admin'
import { platformSession } from '@/lib/platform/auth'
import {
  noStoreHeaders,
  platformRouteError,
  readPlatformJsonBody,
  requireSameOrigin,
  requireSameOriginGet,
} from '@/lib/platform/http'
import { ofzCall } from '@/lib/platform/ofz'
import { principalBindingWriteSchema } from '@/lib/platform/principal-bindings'
import {
  ListPrincipalBindingsResponseSchema,
  PlatformAuthorizationService,
  PutPrincipalBindingResponseSchema,
} from '@/lib/tengri/generated/proompteng/authz/v1/platform_pb'

export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  try {
    requireSameOriginGet(request)
    const identity = await requireAdminIdentity(request)
    if (new URL(request.url).searchParams.size) {
      return Response.json({ error: 'Invalid principal bindings query' }, { status: 400, headers: noStoreHeaders() })
    }
    const result = await ofzCall(
      PlatformAuthorizationService.method.listPrincipalBindings,
      { administrator: platformSession(identity) },
      request.signal,
    )
    return Response.json(toJson(ListPrincipalBindingsResponseSchema, result), { headers: noStoreHeaders() })
  } catch (error) {
    return platformRouteError(error)
  }
}

export async function POST(request: Request) {
  try {
    requireSameOrigin(request)
    const identity = await requireAdminIdentity(request)
    const body = principalBindingWriteSchema.parse(
      await readPlatformJsonBody(request, { subject: identity.subject, maxBytes: 16_384 }),
    )
    const result = await ofzCall(
      PlatformAuthorizationService.method.putPrincipalBinding,
      {
        ...body,
        administrator: platformSession(identity),
      },
      request.signal,
    )
    return Response.json(toJson(PutPrincipalBindingResponseSchema, result), { headers: noStoreHeaders() })
  } catch (error) {
    if (error instanceof z.ZodError) {
      return Response.json({ error: 'Invalid principal binding request' }, { status: 400, headers: noStoreHeaders() })
    }
    return platformRouteError(error)
  }
}
