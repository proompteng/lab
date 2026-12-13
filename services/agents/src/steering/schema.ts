import { z } from 'zod'

export const STEERING_MESSAGE_MAX_BYTES = 16 * 1024
export const STEERING_AUDIENCE = 'agents-steering'
export const STEERING_TOKEN_PATH = '/var/run/secrets/agents-steering/token'
export const STEERING_WORKSPACE_UID_HEADER = 'x-agent-run-workspace-uid'
export const STEERING_ATTEMPT_GENERATION_HEADER = 'x-agent-run-attempt-generation'

export const steeringModeSchema = z.enum(['steer', 'interrupt', 'pause', 'resume'])
export const steeringReasoningEffortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'])
export const steeringStatusSchema = z.enum(['queued', 'delivered', 'applied', 'rejected'])
export const steeringDirectiveIdSchema = z.uuid()
export const steeringRunNameSchema = z
  .string()
  .max(253)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/)
export const steeringNamespaceSchema = z
  .string()
  .max(63)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/)

const message = z
  .string()
  .trim()
  .max(STEERING_MESSAGE_MAX_BYTES)
  .refine((value) => new TextEncoder().encode(value).length <= STEERING_MESSAGE_MAX_BYTES, 'Message exceeds 16 KiB')

export const steeringInputSchema = z
  .strictObject({
    mode: steeringModeSchema,
    message: message.optional(),
    effort: steeringReasoningEffortSchema
      .optional()
      .describe('Use steer for subsequent Codex turns or interrupt to resume now on the same thread and workspace.'),
  })
  .refine(({ mode, message, effort }) => mode === 'pause' || mode === 'resume' || Boolean(message || effort), {
    path: ['message'],
    message: 'A nonempty message or effort is required for steer and interrupt',
  })
  .refine(({ mode, effort }) => !effort || mode === 'steer' || mode === 'interrupt', {
    path: ['effort'],
    message: 'Effort is not supported for pause or resume',
  })
export type SteeringInput = z.infer<typeof steeringInputSchema>
export const steeringSenderSchema = z.string().trim().min(1).max(256)
const note = z.string().trim().max(256)

export const agentRunSteeringDirectiveSchema = steeringInputSchema.safeExtend({
  id: steeringDirectiveIdSchema,
  seq: z.number().int().positive(),
  sender: steeringSenderSchema,
  createdAt: z.iso.datetime({ offset: true }),
  status: steeringStatusSchema,
  acknowledgedAt: z.iso.datetime({ offset: true }).optional(),
  note: note.optional(),
})

export type AgentRunSteeringDirective = z.infer<typeof agentRunSteeringDirectiveSchema>
export const steeringAckSchema = z.strictObject({
  status: steeringStatusSchema.exclude(['queued']),
  note: note.optional(),
})
export type SteeringAck = z.infer<typeof steeringAckSchema>

export const steeringDirectivesSchema = z.array(agentRunSteeringDirectiveSchema)
export const steeringPath = (name: string, namespace: string, action = 'steering') =>
  `/v1/agent-runs/${encodeURIComponent(name)}/${action}?namespace=${encodeURIComponent(namespace)}`

export const MAX_STEERING_DIRECTIVES = 128
const kubeMetadata = z.object({
  name: steeringRunNameSchema,
  namespace: steeringNamespaceSchema,
  uid: z.string().min(1),
  deletionTimestamp: z.string().nullish(),
})
export const steeringRunSchema = z.object({
  metadata: kubeMetadata,
  status: z
    .object({
      phase: z.string().optional(),
      runtimeRef: z
        .object({
          type: z.string(),
          name: z.string().optional(),
          namespace: z.string().optional(),
          uid: z.string().optional(),
          workspaceUid: z.string().optional(),
          attemptGeneration: z.number().int().min(1).optional(),
        })
        .optional(),
    })
    .optional(),
})
export const steeringConfigMapSchema = z.object({
  metadata: z.object({
    resourceVersion: z.string().min(1),
    name: z.string(),
    namespace: z.string(),
    deletionTimestamp: z.string().nullish(),
    ownerReferences: z.array(z.object({ apiVersion: z.string(), kind: z.string(), name: z.string(), uid: z.string() })),
  }),
  data: z.record(z.string(), z.string()),
})
export const steeringQueueSchema = z
  .strictObject({
    directives: steeringDirectivesSchema.max(MAX_STEERING_DIRECTIVES),
    claims: z.record(z.uuid(), z.string()),
  })
  .refine(
    ({ directives, claims }) =>
      directives.every(
        (directive, index) =>
          (index === 0 || directives[index - 1]!.seq < directive.seq) &&
          (directive.status === 'delivered') === Object.hasOwn(claims, directive.id),
      ) &&
      new Set(directives.map(({ id }) => id)).size === directives.length &&
      Object.keys(claims).length === directives.filter(({ status }) => status === 'delivered').length,
  )

export type SteeringQueue = z.infer<typeof steeringQueueSchema>
