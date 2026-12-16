import { z } from 'zod'
import { policyReasonSchema } from './policies'

export const RESERVED_CONTROL_PLANE_PRINCIPALS = new Set([
  'system:serviceaccount:agents:agents-sa',
  'system:serviceaccount:agents:agents-swarm',
  'system:serviceaccount:agents:agents-provider-admission',
])

export const isForbiddenHumanPrincipal = (value: string) =>
  RESERVED_CONTROL_PLANE_PRINCIPALS.has(value) || value.startsWith('system:') || value.toLowerCase() === 'admin'

export const principalBindingReasonSchema = policyReasonSchema.refine(
  (value) => new TextEncoder().encode(value).length <= 256,
  'Use a shorter reason',
)

export const principalBindingWriteSchema = z
  .strictObject({
    operationId: z.uuid(),
    issuerNamespace: z.enum(['kubernetes', 'oidc']),
    principal: z
      .string()
      .trim()
      .min(1, 'Enter an external principal')
      .max(256)
      .regex(/^[\x21-\x7e]+$/, 'Use printable ASCII characters without spaces')
      .refine(
        (value) => !RESERVED_CONTROL_PLANE_PRINCIPALS.has(value),
        'Reserved control-plane service accounts cannot be bound',
      ),
    humanId: z.string().regex(/^[0-9a-f]{64}$/, 'Choose a workspace person'),
    enabled: z.boolean(),
    reason: principalBindingReasonSchema,
  })
  .superRefine((data, ctx) => {
    if (data.enabled && isForbiddenHumanPrincipal(data.principal)) {
      ctx.addIssue({
        code: 'custom',
        path: ['principal'],
        message: 'Shared service accounts and generic admin principals cannot be bound to a personal human identity',
      })
    }
  })

export type PrincipalBindingWrite = z.infer<typeof principalBindingWriteSchema>
