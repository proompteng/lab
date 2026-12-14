import { z } from 'zod'

import { steeringNamespaceSchema, steeringRunNameSchema } from '../steering/schema'

export const SWARM_API_VERSION = 'swarm.proompteng.ai/v1alpha1'
export const SWARM_AUDIENCE = 'agents.proompteng.ai/swarm'
export const SWARM_TOKEN_DIR = '/var/run/secrets/agents-swarm'
export const SWARM_LABEL = 'agents.proompteng.ai/swarm-uid'
export const SWARM_MEMBER = 'agents.proompteng.ai/swarm-member'
export const SWARM_RUN_CONFIG = 'agents.proompteng.ai/swarm-run'
export const SWARM_WORKSPACE_BINDING = 'agents.proompteng.ai/swarm-workspace'
export const SWARM_WORKSPACE_VOLUME = 'agents-swarm-workspace'
export const SWARM_EXECUTION_MODE_RESTATE = 'restate'
export const SWARM_LOGICAL_OP_ID = 'agents.proompteng.ai/swarm-operation-id'
export const SWARM_INPUT_DIGEST = 'agents.proompteng.ai/swarm-input-digest'
export const SWARM_ATTEMPT_GENERATION = 'agents.proompteng.ai/swarm-attempt'
export const SWARM_WORKSPACE_UID = 'agents.proompteng.ai/swarm-workspace-uid'
export const SWARM_CHECKPOINT_DIGEST = 'agents.proompteng.ai/swarm-checkpoint-digest'
export const SWARM_WORKSPACE_UID_HEADER = 'x-swarm-workspace-uid'
export const SWARM_ATTEMPT_HEADER = 'x-swarm-attempt'
export const SWARM_OPERATION_ID_HEADER = 'x-swarm-operation-id'
export const SWARM_BRIDGE_PATH = '/var/run/agents-swarm/bridge.mjs'
export const SWARM_WORKSPACE_PATH = '/workspace/lab'
export const SWARM_SESSION_PATH = '/workspace/.swarm-sessions'
export const swarmMemberLabel = (name: string) => `m-${name}-m`
export const MAX_MEMBERS = 32
export const MAX_WAIT_SECONDS = 120
export const SWARM_NAME = steeringRunNameSchema
export const SWARM_NAMESPACE = steeringNamespaceSchema

const int64Max = 9_223_372_036_854_775_807n
export const sequence = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine((value) => BigInt(value) <= int64Max, 'Sequence exceeds int64')
const inputSequence = z.union([sequence, z.number().int().nonnegative()]).transform(String)
export const memberName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,23}$/)
export const workerName = memberName.refine(
  (name) => !['all', 'coordinator', 'human', 'monitor'].includes(name) && !name.startsWith('coordinator-'),
  'Reserved swarm member name',
)
export const workspace = z.enum(['inherit', 'share', 'branch'])
export const modelName = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:/@+-]*$/)
const text = z.string().trim().min(1).max(4096)
const title = z.string().trim().min(1).max(160)
const optionalProfile = {
  provider: SWARM_NAME.optional(),
  model: modelName.optional(),
  workspace: workspace.optional(),
}
const profile = z.strictObject({ ...optionalProfile, provider: SWARM_NAME })
const provider = z.strictObject({
  name: SWARM_NAME,
  agentRef: SWARM_NAME,
  models: z.array(modelName).max(32).optional(),
})
const gitRef = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/)
  .refine(
    (ref) =>
      !ref.includes('..') &&
      ref.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock') && !part.endsWith('.')),
    'Invalid Git branch',
  )

export const coordinationSchema = z
  .strictObject({
    title: title.optional(),
    brief: text,
    coordinator: profile,
    workers: z
      .array(profile.extend({ name: workerName, brief: text }))
      .max(MAX_MEMBERS - 1)
      .default([]),
    providers: z.array(provider).min(1).max(MAX_MEMBERS),
    vcs: z
      .strictObject({
        providerRef: SWARM_NAME,
        repository: z
          .string()
          .max(253)
          .regex(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/)
          .refine((repo) => repo.split('/').every((part) => part !== '.' && part !== '..'), 'Invalid repository'),
        baseBranch: gitRef,
      })
      .optional(),
    workspaceStorageClassName: z.union([z.literal(''), SWARM_NAME]).optional(),
    steerMentions: z.boolean().default(false),
    execution: z.literal(SWARM_EXECUTION_MODE_RESTATE).optional(),
  })
  .superRefine((config, ctx) => {
    const unique = (values: string[]) => new Set(values).size === values.length
    if (!unique(config.workers.map(({ name }) => name)))
      ctx.addIssue({ code: 'custom', message: 'Duplicate swarm worker name' })
    if (!unique(config.providers.map(({ name }) => name)))
      ctx.addIssue({ code: 'custom', message: 'Duplicate swarm provider profile' })
    for (const member of [config.coordinator, ...config.workers]) {
      const choice = config.providers.find(({ name }) => name === member.provider)
      if (!choice || (member.model && !choice.models?.includes(member.model)))
        ctx.addIssue({
          code: 'custom',
          message: 'Member provider and model must be authorized by spec.coordination.providers',
        })
      if (member.workspace && member.workspace !== 'inherit' && !config.vcs)
        ctx.addIssue({ code: 'custom', message: 'Isolated branches require spec.coordination.vcs' })
    }
  })
export type Coordination = z.infer<typeof coordinationSchema>

export const monitorSchema = z.strictObject({
  enabled: z.boolean().optional(),
  staleAfterSeconds: z.number().int().min(10).max(86_400).optional(),
  checkIntervalSeconds: z.number().int().min(5).max(3_600).optional(),
  steer: z.boolean().optional(),
})

export const boardRead = z
  .strictObject({
    since: inputSequence.optional(),
    seqs: z.array(inputSequence).min(1).max(100).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    status: z.boolean().optional(),
  })
  .refine(
    ({ status, seqs, since, limit }) =>
      !(status && (seqs || since !== undefined || limit)) && !(seqs && (since !== undefined || limit)),
    'Choose one of status, exact seqs, or cursor pagination',
  )
export const postInput = z.strictObject({
  text,
  kind: z.enum(['message', 'status', 'handoff']).default('message'),
  urgent: z.boolean().default(false).describe('Steer addressed working members if enabled for this swarm'),
})
export const waitInput = z.strictObject({
  since: inputSequence,
  mentions_only: z.boolean().default(true),
})
const add = z.strictObject({
  action: z.literal('add'),
  name: workerName,
  brief: text,
  ...optionalProfile,
  n: z
    .number()
    .int()
    .min(1)
    .max(MAX_MEMBERS - 1)
    .optional(),
  tasks: z
    .array(text)
    .min(1)
    .max(MAX_MEMBERS - 1)
    .optional(),
  fork: memberName.optional(),
})
export const swarmAction = z
  .discriminatedUnion('action', [
    z.strictObject({ action: z.literal('status') }),
    z.strictObject({ action: z.literal('models'), all: z.boolean().optional() }),
    z.strictObject({ action: z.literal('title'), title }),
    add,
    z.strictObject({
      action: z.literal('model'),
      name: memberName.optional(),
      provider: SWARM_NAME.optional(),
      model: modelName.optional(),
      reason: text,
    }),
    z.strictObject({
      action: z.literal('kill'),
      name: memberName.optional(),
      cleanupWorkspace: z.boolean().default(false),
    }),
  ])
  .superRefine((action, ctx) => {
    if (action.action === 'add' && action.n !== undefined && action.tasks)
      ctx.addIssue({ code: 'custom', message: 'n and tasks are mutually exclusive' })
    if (action.action === 'model' && !action.provider && !action.model)
      ctx.addIssue({ code: 'custom', message: 'Specify a provider or model' })
  })
export type SwarmAction = z.infer<typeof swarmAction>

export const messageKind = z.enum(['brief', 'message', 'status', 'handoff', 'monitor'])
export const boardPost = z.object({
  seq: sequence,
  sender: memberName,
  mentions: z.array(memberName),
  text: z.string(),
  kind: messageKind,
  createdAt: z.iso.datetime(),
})
export type BoardPost = z.infer<typeof boardPost>
export type SwarmKey = { namespace: string; name: string; uid: string }

export const swarmRunConfig = z.strictObject({
  member: memberName,
  provider: SWARM_NAME,
  model: modelName.optional(),
  claim: SWARM_NAME,
  sessionId: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/)
    .optional(),
})
export type SwarmRunConfig = z.infer<typeof swarmRunConfig>

export class SwarmError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'SwarmError'
  }
}

export const parseInput = <T extends z.ZodType>(schema: T, value: unknown): z.output<T> => {
  const result = schema.safeParse(value)
  if (result.success) return result.data
  // Never echo untrusted values verbatim (including unrecognized keys).
  throw new SwarmError(400, 'Invalid swarm input. Check the schema and supported options.')
}
