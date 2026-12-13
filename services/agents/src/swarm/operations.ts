import type { z } from 'zod'

import { RESOURCE_MAP, type KubernetesClient } from '../server/kube-types'
import type { OpaqueResultReadOutcome } from '../server/agents-controller/workflow-checkpoint'
import {
  ProviderAuthorizationError,
  resolveEffectiveProviderModel,
  type AgentProviderAuthorizationConfig,
} from '../server/provider-auth/contract'
import {
  AgentProviderStage,
  getProviderAuthorizer,
  type AgentProviderAuthorizer,
} from '../server/provider-auth/ofz-client'
import {
  assertSwarmRunnerFence,
  validateSwarmOpaqueResultRef,
  verifySwarmResultBody,
  type SwarmMemberCheckpoint,
  type SwarmOpaqueResultRef,
} from './durable'
import { advanceMember, canReplaceMember, isAssigned, reservation } from './member-machine'
import { resolveProfile, resolveSwarmProtectedProviders, swarmModels, type Swarm } from './resources'
import {
  MAX_MEMBERS,
  MAX_WAIT_SECONDS,
  SwarmError,
  workerName,
  type BoardPost,
  type SwarmAction,
  type boardRead,
  type postInput,
  type waitInput,
  type SwarmKey,
} from './schema'
import type { SwarmSignals } from './signals'
import {
  addressedTo,
  after,
  memberCheckpointSnapshot,
  memberSnapshot,
  mentionsOf,
  nowIso,
  redactBoardText,
  workspaceClaim,
  type Actor,
  type Member,
  type Roster,
} from './state'
import type { BoardTransaction, SwarmStore } from './store'

export const requireMember = (actor: Actor, roster: Roster) => {
  if (!('run' in actor)) return undefined
  const member = roster.members.find(({ name }) => name === actor.name)
  if (!member || !isAssigned(member) || member.run?.name !== actor.run.name || member.run.uid !== actor.run.uid) {
    throw new SwarmError(403, 'Runner is no longer the active member')
  }
  return member
}

const mayManage = (actor: Actor, member: Member) =>
  actor.name === 'human' ||
  actor.name === 'coordinator' ||
  actor.name === member.name ||
  actor.name === member.spawnedBy

export const handoffGuide =
  'Use Auto Ontology (auto_ontology) to check domain terminology and prior analyses when relevant. ' +
  'Post a handoff with the result, evidence, branch/commit or PR, and what the next worker should do. ' +
  'For the final coordinator handoff, save reusable lessons with the authorized Agents memory_save tool, including the repository and verified commit. Cite the note ID in the handoff. If memory_save is not available, include the distilled lesson in your handoff for an operator to save. ' +
  'Do not put secrets or raw transcripts on the board or in memory.'

const snapshot = (value: BoardTransaction['value']) => ({
  title: value.title,
  head: value.head,
  members: value.roster.members.map(memberSnapshot),
})

const landableBranch = (key: SwarmKey, name: string) => `codex/swarm-${key.name}-${name}`

type MemberInput = {
  name: string
  brief: string
  agentRef: string
  provider: string
  model?: string
  workspace?: Member['workspaceMode']
  fork?: Member
}

const spawn = async (tx: BoardTransaction, swarm: Swarm, input: MemberInput, sender: string) => {
  const key = swarm.metadata
  const vcs = swarm.spec.coordination.vcs
  const workspaceMode = input.workspace ?? 'inherit'
  if (workspaceMode !== 'inherit' && !vcs) throw new SwarmError(400, 'Isolated branches require swarm VCS')
  const forkNote = input.fork
    ? `\nForked from ${input.fork.name}. Read its brief #${input.fork.briefSeq}${input.fork.lastPost ? ` and last post #${input.fork.lastPost.seq}` : ''} for context.`
    : ''
  const baseBranch = input.fork?.branch ?? vcs?.baseBranch
  const brief = await publish(tx, sender, 'brief', `@${input.name} ${input.brief}${forkNote}`)
  const member: Member = {
    name: input.name,
    agentRef: input.agentRef,
    provider: input.provider,
    model: input.model,
    workspaceMode,
    workspaceClaim: workspaceClaim(key, input.name),
    workspaceBinding: crypto.randomUUID(),
    baseBranch,
    branch: workspaceMode === 'inherit' ? baseBranch : landableBranch(key, input.name),
    spawnedBy: sender,
    forkedFrom: input.fork?.name,
    briefSeq: brief.seq,
    state: 'stopped',
    stateSince: nowIso(),
    attempt: 0,
    seen: '0',
    addressed: brief.seq,
    unresolved: true,
  }
  tx.value.roster.members.push(member)
  advanceMember(member, { type: 'assign', seq: brief.seq, ...reservation(brief.createdAt) })
  return memberSnapshot(member)
}

export const initializeSwarm = async (store: SwarmStore, kube: Pick<KubernetesClient, 'get'>, swarm: Swarm) => {
  const config = swarm.spec.coordination
  await store.lock(
    swarm.metadata,
    async (tx) => {
      if (tx.value.roster.members.length) return
      const initial = [{ ...config.coordinator, name: 'coordinator', brief: config.brief }, ...config.workers]
      const profiles = await Promise.all(
        initial.map((member) => resolveProfile(kube, swarm.metadata, config, member.provider, member.model)),
      )
      for (const [i, member] of initial.entries()) {
        await spawn(tx, swarm, { ...member, ...profiles[i]! }, member.name === 'coordinator' ? 'human' : 'coordinator')
      }
    },
    config.title ?? swarm.metadata.name,
  )
}

export const publish = async (
  tx: BoardTransaction,
  sender: string,
  kind: BoardPost['kind'],
  text: string,
  steer = false,
) => {
  const post = await tx.append(sender, kind, text)
  for (const member of tx.value.roster.members) {
    advanceMember(member, { type: 'post', post, urgent: steer, nonce: crypto.randomUUID() })
  }
  return post
}

const authorizeSwarmProviderAction = async (
  authorizer: AgentProviderAuthorizer,
  swarm: Swarm,
  actor: Actor,
  auth: AgentProviderAuthorizationConfig,
  action: 'board' | 'update' | 'add' | 'model' | 'restart' | 'resume' | 'delegate',
  target: { memberName?: string; agentRef?: string; model?: string } = {},
) => {
  const isRunner = 'run' in actor
  if (!isRunner && !actor.principal) {
    throw new SwarmError(403, 'Verified operator principal is required for Ofz-protected Swarm providers')
  }
  try {
    const decision = await authorizer.authorize({
      stage: AgentProviderStage.SWARM_ACTION,
      action,
      namespace: swarm.metadata.namespace,
      swarmName: swarm.metadata.name,
      swarmUid: swarm.metadata.uid,
      providerResourceId: auth.resourceId,
      providerAccount: auth.account,
      memberName: target.memberName,
      agentRef: target.agentRef,
      model: target.model,
      ...(isRunner
        ? { actorMemberName: actor.name, actorRunUid: actor.run.uid }
        : { principal: { issuerNamespace: 'kubernetes', principal: actor.principal! } }),
    })
    if (!decision.allowed) {
      throw new SwarmError(403, decision.reason || `Ofz denied Swarm ${action} on provider ${auth.providerName}`)
    }
  } catch (error) {
    if (error instanceof SwarmError) throw error
    if (error instanceof ProviderAuthorizationError) {
      throw new SwarmError(error.status, error.message)
    }
    throw new SwarmError(503, 'Provider authorization service is unavailable')
  }
}

const authorizeAllSwarmProtectedProviders = async (
  authorizer: AgentProviderAuthorizer,
  kube: Pick<KubernetesClient, 'get'>,
  swarm: Swarm,
  actor: Actor,
  action: 'board' | 'update',
) => {
  const protectedProviders = await resolveSwarmProtectedProviders(kube, swarm)
  for (const auth of protectedProviders) {
    await authorizeSwarmProviderAction(authorizer, swarm, actor, auth, action)
  }
  return protectedProviders
}

export const createSwarmOperations = (
  store: SwarmStore,
  signals: Pick<SwarmSignals, 'subscribe'>,
  kube: Pick<KubernetesClient, 'get' | 'list'>,
  authorizer: AgentProviderAuthorizer = getProviderAuthorizer(),
) => ({
  async read(swarm: Swarm, actor: Actor, input: z.output<typeof boardRead>) {
    const current = await store.snapshot(swarm.metadata)
    requireMember(actor, current.roster)
    await authorizeAllSwarmProtectedProviders(authorizer, kube, swarm, actor, 'board')
    if (input.status) return snapshot(current)
    return { posts: await store.read(swarm.metadata.uid, input) }
  },
  async post(swarm: Swarm, actor: Actor, input: z.output<typeof postInput>) {
    const protectedProviders = await authorizeAllSwarmProtectedProviders(authorizer, kube, swarm, actor, 'board')
    const protectedByName = new Map(protectedProviders.map((entry) => [entry.providerName, entry]))
    return store.lock(swarm.metadata, async (tx) => {
      requireMember(actor, tx.value.roster)
      if (protectedByName.size > 0) {
        const previewPost: BoardPost = {
          seq: String(BigInt(tx.value.head) + 1n),
          sender: actor.name,
          kind: input.kind,
          text: redactBoardText(input.text),
          mentions: mentionsOf(redactBoardText(input.text)),
          createdAt: nowIso(),
        }
        for (const member of tx.value.roster.members) {
          if (member.state === 'killed' || member.run) continue
          const auth = protectedByName.get(member.provider)
          if (!auth) continue
          if (addressedTo(previewPost, member.name)) {
            const providerResource = await kube.get(
              RESOURCE_MAP.AgentProvider,
              member.provider,
              swarm.metadata.namespace,
            )
            const model = providerResource
              ? resolveEffectiveProviderModel(providerResource, member.model)
              : (member.model ?? '')
            await authorizeSwarmProviderAction(authorizer, swarm, actor, auth, 'resume', {
              memberName: member.name,
              agentRef: member.agentRef,
              model,
            })
          }
        }
      }
      return {
        post: await publish(
          tx,
          actor.name,
          input.kind,
          input.text,
          input.urgent && swarm.spec.coordination.steerMentions,
        ),
      }
    })
  },
  async action(swarm: Swarm, actor: Actor, input: SwarmAction) {
    const key = swarm.metadata
    const config = swarm.spec.coordination
    if (input.action === 'status' || input.action === 'models') {
      const current = await store.snapshot(key)
      requireMember(actor, current.roster)
      await authorizeAllSwarmProtectedProviders(authorizer, kube, swarm, actor, 'board')
      return input.action === 'status'
        ? snapshot(current)
        : { providers: await swarmModels(kube, swarm, input.all === true) }
    }
    const protectedProviders = await resolveSwarmProtectedProviders(kube, swarm)
    return store.lock(key, async (tx) => {
      const roster = tx.value.roster
      const caller = requireMember(actor, roster)
      if (input.action === 'title') {
        if (actor.name !== 'coordinator' && actor.name !== 'human')
          throw new SwarmError(403, 'Only the coordinator or an operator can change the title')
        for (const auth of protectedProviders) {
          await authorizeSwarmProviderAction(authorizer, swarm, actor, auth, 'update')
        }
        tx.value.title = redactBoardText(input.title)
        return snapshot(tx.value)
      }
      if (input.action === 'add') {
        const count = input.tasks?.length ?? input.n
        const names =
          count === undefined ? [input.name] : Array.from({ length: count }, (_, i) => `${input.name}-${i + 1}`)
        if (names.some((name) => !workerName.safeParse(name).success))
          throw new SwarmError(400, 'Generated worker names must fit the roster name limit')
        if (roster.members.length + names.length > MAX_MEMBERS) throw new SwarmError(409, 'Swarm roster is full')
        if (names.some((name) => roster.members.some((member) => member.name === name)))
          throw new SwarmError(409, 'A swarm member already uses one of these names')
        const fork = input.fork ? roster.members.find(({ name }) => name === input.fork) : undefined
        if (input.fork && !fork) throw new SwarmError(404, 'Fork source not found')
        const profile = await resolveProfile(
          kube,
          key,
          config,
          input.provider ?? caller?.provider ?? config.coordinator.provider,
          input.model,
        )
        if (profile.authorization) {
          const addAction = 'run' in actor ? 'delegate' : 'add'
          for (const name of names) {
            await authorizeSwarmProviderAction(authorizer, swarm, actor, profile.authorization, addAction, {
              memberName: name,
              agentRef: profile.agentRef,
              model: profile.effectiveModel,
            })
          }
        } else if (protectedProviders.length > 0 && actor.name === 'human') {
          for (const auth of protectedProviders) {
            await authorizeSwarmProviderAction(authorizer, swarm, actor, auth, 'update')
          }
        }
        const members = []
        for (const [i, name] of names.entries()) {
          const slice = input.tasks?.[i]
          members.push(
            await spawn(
              tx,
              swarm,
              {
                name,
                brief: slice ? `${input.brief}\n\nYour slice: ${slice}` : input.brief,
                provider: profile.provider,
                agentRef: profile.agentRef,
                model: profile.model,
                workspace: input.workspace,
                fork,
              },
              actor.name,
            ),
          )
        }
        return { members }
      }
      const member = roster.members.find(({ name }) => name === (input.name ?? actor.name))
      if (!member) throw new SwarmError(404, 'Swarm member not found')
      if (!mayManage(actor, member))
        throw new SwarmError(403, 'Only the coordinator, the member or its spawner can manage this member')
      if (input.action === 'kill') {
        if (input.cleanupWorkspace && actor.name !== 'human')
          throw new SwarmError(403, 'Only a Kubernetes operator may delete a retained workspace')
        for (const auth of protectedProviders) {
          await authorizeSwarmProviderAction(authorizer, swarm, actor, auth, 'update', { memberName: member.name })
        }
        advanceMember(member, { type: 'kill', cleanupWorkspace: input.cleanupWorkspace, at: nowIso() })
        tx.notify()
        return { member: memberSnapshot(member) }
      }
      if (!canReplaceMember(member, actor.name)) {
        throw new SwarmError(409, 'Model changes require a waiting or stopped member, or the current caller')
      }
      const profile = await resolveProfile(kube, key, config, input.provider ?? member.provider, input.model)
      if (profile.provider === member.provider && profile.model === member.model)
        throw new SwarmError(409, 'The requested model and provider are already selected')
      if (profile.authorization) {
        await authorizeSwarmProviderAction(authorizer, swarm, actor, profile.authorization, 'model', {
          memberName: member.name,
          agentRef: profile.agentRef,
          model: profile.effectiveModel,
        })
      }
      const previousAuth = protectedProviders.find((entry) => entry.providerName === member.provider)
      if (previousAuth && previousAuth.providerName !== profile.authorization?.providerName) {
        await authorizeSwarmProviderAction(authorizer, swarm, actor, previousAuth, 'update', {
          memberName: member.name,
        })
      }
      const notice = await tx.append(
        actor.name,
        'status',
        `@${member.name} switching to ${profile.provider}${profile.model ? ` / ${profile.model}` : ''}: ${input.reason}`,
      )
      if (caller)
        advanceMember(caller, {
          type: 'post',
          post: notice,
          urgent: false,
          nonce: crypto.randomUUID(),
        })
      advanceMember(member, {
        type: 'replace',
        by: actor.name,
        seq: notice.seq,
        profile: { provider: profile.provider, agentRef: profile.agentRef, model: profile.model },
        ...reservation(notice.createdAt),
      })
      return { member: memberSnapshot(member) }
    })
  },
  async wait(swarm: Swarm, actor: Actor, input: z.output<typeof waitInput>, signal: AbortSignal) {
    if (!('run' in actor)) throw new SwarmError(403, 'Only an active runner can wait')
    await authorizeAllSwarmProtectedProviders(authorizer, kube, swarm, actor, 'board')
    const key = swarm.metadata
    const deadline = AbortSignal.timeout(MAX_WAIT_SECONDS * 1000)
    const combined = AbortSignal.any([signal, deadline])
    const id = crypto.randomUUID()
    const subscription = await signals.subscribe(key.uid, combined)
    try {
      let begin = true
      for (;;) {
        combined.throwIfAborted()
        const result = await store.lock(key, async (tx) => {
          const member = requireMember(actor, tx.value.roster)!
          if (begin) {
            if (after(input.since, tx.value.head) || after(member.seen, input.since))
              throw new SwarmError(
                400,
                'Wait cursor must be at or after the last acknowledged sequence and no later than the head',
              )
          } else if (member.wait?.id !== id) {
            throw new SwarmError(409, 'Wait was replaced by another call')
          }
          const posts = await tx.sinceOnMatch(member.name, input.since, input.mentions_only)
          advanceMember(member, {
            type: 'wait',
            wait: { id, since: input.since, mentionsOnly: input.mentions_only },
            previousId: begin ? undefined : id,
            runNonce: member.run!.nonce,
            ready: posts !== null,
            at: nowIso(),
          })
          return posts ? { posts } : null
        })
        if (result) return result
        begin = false
        await subscription.next()
      }
    } catch (error) {
      if (deadline.aborted && !signal.aborted) return { posts: [], timedOut: true }
      throw error
    } finally {
      subscription.close()
    }
  },
  /**
   * Retry a stopped/drained Swarm member assignment while preserving its logical operation ID
   * and incrementing attempt generation to fence any prior writer.
   */
  retry(swarm: Swarm, actor: Actor, input: { name?: string }) {
    return store.lock(swarm.metadata, async (tx) => {
      const roster = tx.value.roster
      requireMember(actor, roster)
      const targetName = input.name ?? actor.name
      const member = roster.members.find(({ name }) => name === targetName)
      if (!member) throw new SwarmError(404, 'Swarm member not found')
      if (!mayManage(actor, member))
        throw new SwarmError(403, 'Only the coordinator, the member or its spawner can manage this member')
      if (member.state !== 'stopped' || member.replace || member.run) {
        throw new SwarmError(409, 'Retry requires a stopped, fully drained swarm member')
      }
      if (!member.lastOperationId) {
        throw new SwarmError(409, 'Swarm member has no prior logical operation to retry')
      }
      advanceMember(member, { type: 'retry', ...reservation() })
      tx.notify()
      return { member: memberSnapshot(member), checkpoint: memberCheckpointSnapshot(member) }
    })
  },
  /**
   * Record a verified checkpoint for the active runner using only opaque, access-controlled
   * result references and digests (never raw model text or auth material).
   */
  recordCheckpoint(
    swarm: Swarm,
    actor: Actor,
    input: {
      workspaceUid: string
      attemptGeneration: number
      logicalOperationId: string
      boardSeq: string
      resultRef?: SwarmOpaqueResultRef
      sessionId?: string
    },
    reader?: { readResultBody: (ref: SwarmOpaqueResultRef) => Promise<OpaqueResultReadOutcome> },
  ) {
    return store.lock(swarm.metadata, async (tx) => {
      if (!('run' in actor)) throw new SwarmError(403, 'Only an active runner can record a checkpoint')
      const member = requireMember(actor, tx.value.roster)!
      assertSwarmRunnerFence(member, {
        workspaceUid: input.workspaceUid,
        attemptGeneration: input.attemptGeneration,
        logicalOperationId: input.logicalOperationId,
      })
      if (!member.run?.inputDigest) {
        throw new SwarmError(409, 'Active swarm run has no bound canonical input digest')
      }
      if (after(input.boardSeq, tx.value.head)) {
        throw new SwarmError(400, 'Checkpoint board sequence cannot exceed board head')
      }
      let verifiedRef: SwarmOpaqueResultRef | undefined
      if (input.resultRef) {
        const expectedScope = {
          namespace: swarm.metadata.namespace,
          agentRunName: actor.run.name,
          agentRunUid: actor.run.uid,
          logicalOperationId: input.logicalOperationId,
          swarmUid: swarm.metadata.uid,
          member: member.name,
        }
        if (reader) {
          const verified = await verifySwarmResultBody(input.resultRef, expectedScope, reader)
          if (!verified.ok) {
            throw new SwarmError(verified.reason === 'scope_mismatch' ? 403 : 409, verified.message)
          }
          verifiedRef = verified.ref
        } else {
          verifiedRef = validateSwarmOpaqueResultRef(input.resultRef, expectedScope)
        }
      }
      const checkpoint: SwarmMemberCheckpoint = {
        operationId: input.logicalOperationId,
        inputDigest: member.run.inputDigest,
        workspaceUid: input.workspaceUid,
        attempt: member.attempt,
        boardSeq: input.boardSeq,
        ...(member.branch ? { branch: member.branch } : {}),
        ...(member.baseBranch ? { baseBranch: member.baseBranch } : {}),
        ...(input.sessionId ? { session: { provider: member.provider, id: input.sessionId } } : {}),
        ...(verifiedRef ? { resultRef: verifiedRef } : {}),
        recordedAt: nowIso(),
      }
      member.checkpoint = checkpoint
      if (input.sessionId) {
        advanceMember(member, { type: 'savedSession', runNonce: member.run.nonce, session: input.sessionId })
      }
      return { checkpoint: memberCheckpointSnapshot(member) }
    })
  },
})
