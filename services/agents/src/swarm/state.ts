import { createHash } from 'node:crypto'

import { z } from 'zod'

import { redactInspectionText } from '../runner-redact'
import { logicalOperationIdSchema, sha256DigestSchema } from '../server/agents-controller/workflow-checkpoint'
import { swarmMemberCheckpointSchema, swarmWriteOutcomeSchema } from './durable'
import { memberName, sequence, workspace, type BoardPost, type SwarmKey } from './schema'

const time = z.iso.datetime()
const memberState = z.object({
  name: memberName,
  provider: z.string(),
  model: z.string().optional(),
  agentRef: z.string(),
  workspaceMode: workspace,
  workspaceClaim: z.string(),
  workspaceBinding: z.uuid(),
  workspaceUid: z.string().optional(),
  workspaceCleanup: z.enum(['retained', 'requested', 'deleted']).optional(),
  baseBranch: z.string().optional(),
  branch: z.string().optional(),
  spawnedBy: memberName,
  forkedFrom: memberName.optional(),
  briefSeq: sequence,
  state: z.enum(['waiting', 'working', 'stopped', 'killed']),
  stateSince: time,
  run: z
    .object({
      name: z.string(),
      nonce: z.uuid(),
      uid: z.string().optional(),
      phase: z.string().optional(),
      activatedThrough: sequence,
      provider: z.string(),
      leaseId: z.string().optional(),
      operationId: logicalOperationIdSchema.optional(),
      parentOperationId: logicalOperationIdSchema.optional(),
      inputDigest: sha256DigestSchema.optional(),
      writeOutcome: swarmWriteOutcomeSchema.optional(),
      restateInvocationId: z.string().trim().min(1).max(256).optional(),
    })
    .optional(),
  lastRunPhase: z.string().optional(),
  lastOperationId: logicalOperationIdSchema.optional(),
  lastInputDigest: sha256DigestSchema.optional(),
  checkpoint: swarmMemberCheckpointSchema.optional(),
  attempt: z.number().int().nonnegative(),
  session: z.object({ provider: z.string(), id: z.string() }).optional(),
  wait: z.object({ id: z.string(), since: sequence, mentionsOnly: z.boolean() }).optional(),
  seen: sequence,
  addressed: sequence,
  lastPost: z.object({ seq: sequence, at: time }).optional(),
  pendingSteer: sequence.optional(),
  unresolved: z.boolean(),
  replace: z.boolean().optional(),
})

export const rosterSchema = z.object({
  members: z.array(memberState),
  nextMonitorAt: time.optional(),
  lastMonitorAt: time.optional(),
})
export type Roster = z.infer<typeof rosterSchema>
export type Member = z.infer<typeof memberState>
export type Actor = { name: 'human'; principal?: string } | { name: string; run: { name: string; uid: string } }
export const nowIso = () => new Date().toISOString()
export const after = (left: string, right: string) => BigInt(left) > BigInt(right)

export const workspaceClaim = (swarm: SwarmKey, member: string) =>
  `swarm-${createHash('sha256')
    .update(JSON.stringify([swarm.uid, member]))
    .digest('hex')
    .slice(0, 24)}`

export const mentionsOf = (value: string) => [
  ...new Set(
    [...value.matchAll(/(?<!\[REDACTED\])(?<![a-zA-Z0-9_@.+/-])@([a-z0-9][a-z0-9_-]{0,23})(?![a-zA-Z0-9_-])/g)].map(
      (match) => match[1]!,
    ),
  ),
]
export const addressedTo = (post: BoardPost, member: string) =>
  post.sender !== member && (post.mentions.includes(member) || post.mentions.includes('all'))

export const redactBoardText = (text: string) =>
  text
    .split('\n')
    .map(redactInspectionText)
    .join('\n')
    .replaceAll('\0', '')
    // Credentials can be split across lines (for example PEM keys or pasted auth headers).
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED]')
    .replace(/(\bauthorization\s*:\s*(?:bearer|basic)\s+)[^\s"'\x60,;<>\\]+/gi, '$1[REDACTED]')

export const memberSnapshot = (member: Member) => ({
  name: member.name,
  state: member.state,
  provider: member.provider,
  ...(member.model ? { model: member.model } : {}),
  workspaceMode: member.workspaceMode,
  workspaceClaim: member.workspaceClaim,
  ...(member.workspaceCleanup ? { workspaceCleanup: member.workspaceCleanup } : {}),
  ...(member.branch ? { branch: member.branch } : {}),
  ...(member.baseBranch ? { baseBranch: member.baseBranch } : {}),
  spawnedBy: member.spawnedBy,
  ...(member.forkedFrom ? { forkedFrom: member.forkedFrom } : {}),
  ...(member.run
    ? { agentRunName: member.run.name, runPhase: member.run.phase ?? 'Pending' }
    : member.lastRunPhase
      ? { runPhase: member.lastRunPhase }
      : {}),
  ...(member.state === 'waiting' && member.wait ? { parkedSinceSeq: member.wait.since } : {}),
  ...(member.lastPost ? { lastPostSeq: member.lastPost.seq, lastPostAt: member.lastPost.at } : {}),
  unresolved: member.unresolved,
})

export const memberCheckpointSnapshot = (member: Member) => ({
  name: member.name,
  state: member.state,
  attempt: member.attempt,
  workspaceClaim: member.workspaceClaim,
  ...(member.workspaceUid ? { workspaceUid: member.workspaceUid } : {}),
  ...(member.branch ? { branch: member.branch } : {}),
  ...(member.baseBranch ? { baseBranch: member.baseBranch } : {}),
  ...(member.run?.operationId ? { operationId: member.run.operationId } : {}),
  ...(member.run?.parentOperationId ? { parentOperationId: member.run.parentOperationId } : {}),
  ...(member.run?.inputDigest ? { inputDigest: member.run.inputDigest } : {}),
  ...(member.run?.writeOutcome ? { writeOutcome: member.run.writeOutcome } : {}),
  ...(member.run?.restateInvocationId ? { restateInvocationId: member.run.restateInvocationId } : {}),
  ...(member.lastOperationId ? { lastOperationId: member.lastOperationId } : {}),
  ...(member.checkpoint ? { checkpoint: member.checkpoint } : {}),
})
