import { Argument, Command, Flag } from 'effect/cli'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'

import { redactInspectionText } from '../../../../src/runner-redact'
import { boardRead, postInput, SWARM_NAME, SWARM_NAMESPACE, swarmAction, workspace } from '../../../../src/swarm/schema'
import { usesAgentsHttp } from '../../config'
import { AgentctlContext } from '../context'
import { asAgentctlError, validationError } from '../errors'

const call = (
  name: string | undefined,
  endpoint?: 'board' | 'members',
  body?: object,
  query: Record<string, string | undefined> = {},
) =>
  Effect.gen(function* () {
    const { flags, resolved, config } = yield* AgentctlContext
    if (!usesAgentsHttp(flags, resolved.address))
      return yield* Effect.fail(validationError('Use --server with the swarm gateway HTTP(S) URL'))
    const token = (flags.token || process.env.AGENTCTL_TOKEN || config.token)?.trim()
    if (!token)
      return yield* Effect.fail(validationError('Set AGENTCTL_TOKEN to an authorized Kubernetes bearer token'))
    if (!SWARM_NAMESPACE.safeParse(resolved.namespace).success || (name && !SWARM_NAME.safeParse(name).success))
      return yield* Effect.fail(validationError('Invalid swarm name or namespace'))

    const result = yield* Effect.tryPromise({
      try: async (signal) => {
        const url = new URL(resolved.address)
        if (
          url.username ||
          url.password ||
          (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
        )
          throw validationError('Swarm requires HTTPS or a local port-forward, with no credentials in the URL')
        url.pathname = '/v1/swarms' + (name ? '/' + encodeURIComponent(name) + '/' + endpoint : '')
        url.search = ''
        url.searchParams.set('namespace', resolved.namespace)
        for (const [key, value] of Object.entries(query)) {
          if (value !== undefined) url.searchParams.set(key, value)
        }
        const response = await fetch(url, {
          method: body ? 'POST' : 'GET',
          headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) },
          ...(body ? { body: JSON.stringify(body) } : {}),
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        })
        const payload = await response.json().catch(() => undefined)
        if (!response.ok) {
          const detail =
            typeof payload?.error === 'string'
              ? ': ' + redactInspectionText(payload.error.replaceAll(token, '[REDACTED]')).slice(0, 256)
              : ''
          throw new Error('Swarm HTTP ' + response.status + detail)
        }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Invalid swarm response')
        return payload as Record<string, unknown>
      },
      catch: asAgentctlError,
    })
    console.log(JSON.stringify(result, null, 2))
  })

const swarm = Argument.String('swarm')
const member = Argument.String('member')
const provider = Flag.optional(Flag.String('provider'))
const model = Flag.optional(Flag.String('model'))
const optional = Option.getOrUndefined

const action = (name: string, input: unknown) => {
  const parsed = swarmAction.safeParse(input)
  return parsed.success
    ? call(name, 'members', parsed.data)
    : Effect.fail(validationError(parsed.error.issues[0]?.message ?? 'Invalid swarm action'))
}

export const makeSwarmCommand = () =>
  Command.make('swarm').pipe(
    Command.withDescription('Coordinate AgentRun members through the authenticated swarm gateway.'),
    Command.withSubcommands([
      Command.make('list', {}, () => call(undefined)),
      Command.make('status', { swarm }, ({ swarm }) => call(swarm, 'members')),
      Command.make('models', { swarm, all: Flag.Boolean('all').pipe(Flag.withDefault(false)) }, ({ swarm, all }) =>
        action(swarm, { action: 'models', all }),
      ),
      Command.make('title', { swarm, title: Argument.String('title') }, ({ swarm, title }) =>
        action(swarm, { action: 'title', title }),
      ),
      Command.make(
        'board',
        {
          swarm,
          since: Flag.optional(Flag.String('since')),
          seqs: Flag.optional(Flag.String('seqs').pipe(Flag.withDescription('Comma-separated exact board sequences.'))),
          limit: Flag.optional(Flag.Int('limit')),
        },
        ({ swarm, since, seqs, limit }) => {
          const exact = optional(seqs)
          const parsed = boardRead.safeParse({
            since: optional(since),
            seqs: exact?.split(','),
            limit: optional(limit),
          })
          if (!parsed.success) return Effect.fail(validationError('Invalid board cursor, sequences, or limit'))
          return call(swarm, 'board', undefined, {
            since: parsed.data.since,
            seqs: parsed.data.seqs?.join(','),
            limit: optional(limit)?.toString(),
          })
        },
      ),
      Command.make(
        'post',
        {
          swarm,
          text: Flag.String('text'),
          kind: Flag.Literals('kind', ['message', 'status', 'handoff']).pipe(Flag.withDefault('message')),
          urgent: Flag.Boolean('urgent').pipe(Flag.withDefault(false)),
        },
        ({ swarm, ...input }) => {
          const parsed = postInput.safeParse(input)
          return parsed.success ? call(swarm, 'board', parsed.data) : Effect.fail(validationError('Invalid board post'))
        },
      ),
      Command.make(
        'add',
        {
          swarm,
          member,
          brief: Flag.String('brief'),
          provider,
          model,
          n: Flag.optional(Flag.Int('n')),
          tasks: Flag.atLeast(
            Flag.String('task').pipe(Flag.withDescription('One slice; repeat for multiple shards.')),
            0,
          ),
          fork: Flag.optional(Flag.String('fork')),
          workspace: Flag.optional(Flag.Literals('workspace', workspace.options)),
        },
        ({ swarm, member, brief, provider, model, n, tasks, fork, workspace }) =>
          action(swarm, {
            action: 'add',
            name: member,
            brief,
            provider: optional(provider),
            model: optional(model),
            n: optional(n),
            tasks: tasks.length ? tasks : undefined,
            fork: optional(fork),
            workspace: optional(workspace),
          }),
      ),
      Command.make(
        'model',
        { swarm, member, provider, model, reason: Flag.String('reason') },
        ({ swarm, member, provider, model, reason }) =>
          action(swarm, {
            action: 'model',
            name: member,
            provider: optional(provider),
            model: optional(model),
            reason,
          }),
      ),
      Command.make(
        'kill',
        { swarm, member, cleanupWorkspace: Flag.Boolean('cleanup-workspace').pipe(Flag.withDefault(false)) },
        ({ swarm, member, cleanupWorkspace }) => action(swarm, { action: 'kill', name: member, cleanupWorkspace }),
      ),
    ]),
  )
