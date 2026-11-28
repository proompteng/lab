import { setTimeout as sleep } from 'node:timers/promises'
import { Argument, Command, Flag } from 'effect/cli'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'

import {
  agentRunSteeringDirectiveSchema,
  type AgentRunSteeringDirective,
  type SteeringInput,
  steeringDirectivesSchema,
  steeringInputSchema,
  steeringModeSchema,
  steeringNamespaceSchema,
  steeringPath,
  steeringRunNameSchema,
  steeringSenderSchema,
} from '../../../../src/steering/schema'
import { runSupervisionSchema, type RunSupervision } from '../../../../src/runner-telemetry'
import { asRecord, readNested } from '../../../../src/server/primitives'
import { redactInspectionText } from '../../../../src/runner-redact'
import {
  createSteeringStore,
  loadSteeringRun,
  requireSteerableRun,
  STEERING_RUN_RESOURCE,
  SteeringError,
  type SteeringTarget,
} from '../../../../src/steering/store'
import { inspectRun } from '../../../../src/steering/supervision'

import { usesSteeringHttp } from '../../config'
import { runKubectl, runKubectlOptionalJson } from '../../kube/kubectl'
import { AgentctlContext, type AgentctlContextValue } from '../context'
import { asAgentctlError, validationError } from '../errors'

type Inspection = { snapshot: RunSupervision; directives: AgentRunSteeringDirective[] }
type Client = {
  steer: (input: SteeringInput, signal: AbortSignal) => Promise<AgentRunSteeringDirective>
  list: (signal: AbortSignal) => Promise<AgentRunSteeringDirective[]>
  inspect: (signal: AbortSignal) => Promise<Inspection>
}

const kubectlClient = (target: SteeringTarget, { resolved }: AgentctlContextValue): Client => {
  const options = (signal: AbortSignal) => ({
    namespace: target.namespace,
    kubeconfig: resolved.kubeconfig,
    context: resolved.context,
    signal,
  })
  const commands = (signal: AbortSignal) => {
    const get = (resource: string, name: string) =>
      runKubectlOptionalJson(['get', resource + '/' + name, '-o', 'json', '--request-timeout=10s'], options(signal))
    const run = async (args: string[], body?: unknown) => {
      const result = await runKubectl(
        [...args, '--request-timeout=10s'],
        options(signal),
        body === undefined ? undefined : JSON.stringify(body),
      )
      if (result.exitCode === 0) return result.stdout
      if (/\b(?:Conflict|AlreadyExists)\)/.test(result.stderr))
        throw new SteeringError(409, 'Concurrent Kubernetes steering write')
      // Do not print admission errors that might contain the directive or Kubernetes credentials.
      throw new Error('kubectl ' + args[0] + ' failed; check access in the selected context and namespace')
    }
    const json = async (args: string[], body?: unknown): Promise<unknown> => JSON.parse(await run(args, body))
    const store = createSteeringStore(
      {
        get: (name) => get('configmap', name),
        create: (body) => json(['create', '-f', '-', '-o', 'json'], body),
        update: (_name, _namespace, resourceVersion, data, previous) => {
          const map = asRecord(previous)
          return json(['replace', '-f', '-', '-o', 'json'], {
            ...map,
            metadata: { ...asRecord(map?.metadata), resourceVersion },
            data: { ...asRecord(map?.data), ...data },
          })
        },
      },
      (error) => error instanceof SteeringError && error.status === 409,
    )
    const load = () => loadSteeringRun(target, (name) => get(STEERING_RUN_RESOURCE, name))
    return { run, json, store, load }
  }

  let runUid: string | undefined
  return {
    steer: async (input, signal) => {
      const { load, json, store } = commands(signal)
      const run = await load()
      requireSteerableRun(run)
      const identity = await json(['auth', 'whoami', '-o', 'json'])
      const actor = steeringSenderSchema.safeParse(readNested(identity, ['status', 'userInfo', 'username']))
      if (!actor.success) throw new Error('kubectl auth whoami did not return a sender identity')
      runUid = run.identity.uid
      return store.enqueue(run.identity, input, redactInspectionText(actor.data))
    },
    list: async (signal) => {
      const { load, store } = commands(signal)
      const run = await load()
      if (runUid !== undefined && run.identity.uid !== runUid) throw new Error('AgentRun was replaced while waiting')
      return store.list(run.identity)
    },
    inspect: async (signal) => {
      const { load, run: kubectl, json, store } = commands(signal)
      const run = await load()
      const [directives, snapshot] = await Promise.all([
        store.list(run.identity),
        inspectRun(run, {
          list: async (_namespace, selector) =>
            asRecord(await json(['get', 'pods', '-l', selector, '-o', 'json']))?.items,
          logs: (_namespace, pod, tailLines, limitBytes) =>
            kubectl([
              'get',
              '--raw',
              '/api/v1/namespaces/' +
                encodeURIComponent(target.namespace) +
                '/pods/' +
                encodeURIComponent(pod) +
                '/log?container=agent-runner&tailLines=' +
                tailLines +
                '&limitBytes=' +
                limitBytes,
            ]),
        }),
      ])
      return { snapshot, directives }
    },
  }
}

const serverClient = (target: SteeringTarget, base: string, token: string): Client => {
  const steering = steeringPath(target.name, target.namespace)
  const call = async (path: string, signal: AbortSignal, input?: SteeringInput) => {
    const response = await fetch(new URL(path, base), {
      method: input ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + token, ...(input ? { 'content-type': 'application/json' } : {}) },
      ...(input ? { body: JSON.stringify(input) } : {}),
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      redirect: 'error',
    })
    if (!response.ok) {
      const error = asRecord(await response.json().catch(() => null))?.error
      const detail =
        typeof error === 'string'
          ? ': ' + redactInspectionText(error.replaceAll(token, '[REDACTED]')).slice(0, 256)
          : ''
      throw new Error('Agents HTTP ' + response.status + detail)
    }
    const body: unknown = await response.json()
    const result = asRecord(body)
    if (result?.ok !== true) throw new Error('Invalid Agents steering response')
    return result
  }
  return {
    steer: async (input, signal) =>
      agentRunSteeringDirectiveSchema.parse(
        (await call(steeringPath(target.name, target.namespace, 'steer'), signal, input)).directive,
      ),
    list: async (signal) =>
      steeringDirectivesSchema.parse((await call(steering + '&snapshot=false', signal)).directives),
    inspect: async (signal) => {
      const result = await call(steering, signal)
      return {
        directives: steeringDirectivesSchema.parse(result.directives),
        snapshot: runSupervisionSchema.parse(result.snapshot),
      }
    },
  }
}

const makeClient = (name: string, context: AgentctlContextValue) => {
  const { resolved, flags } = context
  if (
    !steeringRunNameSchema.safeParse(name).success ||
    !steeringNamespaceSchema.safeParse(resolved.namespace).success
  ) {
    throw validationError('Invalid AgentRun name or namespace')
  }
  const target = { name, namespace: resolved.namespace }
  if (usesSteeringHttp(flags, resolved.address)) {
    const url = new URL(resolved.address)
    if (
      url.username ||
      url.password ||
      (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    ) {
      throw validationError('Steering requires an HTTPS server or a local port-forward, with no credentials in the URL')
    }
    const token = (flags.token || process.env.AGENTCTL_TOKEN || context.config.token)?.trim()
    if (!token) throw validationError('Set AGENTCTL_TOKEN to a Kubernetes bearer token for the Agents HTTP server')
    return serverClient(target, url.origin, token)
  }
  if (resolved.mode === 'grpc') throw validationError('Steering uses Kubernetes or an HTTP(S) --server URL, not gRPC')
  return kubectlClient(target, context)
}

const runClient = <T>(run: (client: Client, signal: AbortSignal) => Promise<T>, name: string) =>
  Effect.gen(function* () {
    const context = yield* AgentctlContext
    return yield* Effect.tryPromise({
      try: (signal) => run(makeClient(name, context), signal),
      catch: (error) => asAgentctlError(error),
    })
  })

const safeDirective = (directive: AgentRunSteeringDirective) => ({
  ...directive,
  sender: redactInspectionText(directive.sender),
  ...(directive.message ? { message: redactInspectionText(directive.message) } : {}),
  ...(directive.note ? { note: redactInspectionText(directive.note) } : {}),
})

const duration = (ms: number | null) => {
  if (ms === null) return 'unknown'
  const seconds = Math.floor(ms / 1000)
  const hours = Math.floor(seconds / 3600)
  return (hours ? hours + 'h ' : '') + Math.floor((seconds % 3600) / 60) + 'm ' + (seconds % 60) + 's'
}

const renderInspection = ({ snapshot, directives }: Inspection) =>
  [
    redactInspectionText(snapshot.namespace + '/' + snapshot.name + '  ' + snapshot.phase) +
      (snapshot.paused ? ' (paused)' : '') +
      '  ' +
      duration(snapshot.elapsedMs),
    'Model: ' +
      redactInspectionText(snapshot.model ?? 'unreported') +
      '  Effort: ' +
      redactInspectionText(snapshot.effort ?? 'unreported'),
    'Telemetry: ' +
      snapshot.telemetrySource +
      (snapshot.heartbeatAt ? ' at ' + snapshot.heartbeatAt : '') +
      (snapshot.telemetryError ? ' (' + redactInspectionText(snapshot.telemetryError) + ')' : ''),
    snapshot.usage
      ? 'Tokens: ' +
        snapshot.usage.totalTokens +
        ' total (' +
        snapshot.usage.inputTokens +
        ' in, ' +
        snapshot.usage.outputTokens +
        ' out, ' +
        snapshot.usage.cachedInputTokens +
        ' cached, ' +
        snapshot.usage.reasoningOutputTokens +
        ' reasoning)'
      : 'Tokens: unreported',
    'Quota: ' +
      (snapshot.quota
        ? [snapshot.quota.primary, snapshot.quota.secondary]
            .flatMap((window) =>
              window
                ? [
                    window.usedPercent +
                      '% used' +
                      (window.windowDurationMins ? ' / ' + window.windowDurationMins + 'm' : ''),
                  ]
                : [],
            )
            .join(', ') || 'unreported'
        : 'unreported'),
    'Errors: ' +
      (snapshot.errors ?? 'unreported') +
      (snapshot.lastError ? ' (' + redactInspectionText(snapshot.lastError) + ')' : ''),
    'Active tools:',
    ...(snapshot.activeTools.length
      ? snapshot.activeTools.map(
          (tool) =>
            '  ' +
            redactInspectionText(tool.title) +
            '  ' +
            duration(tool.ageMs) +
            (tool.stalled ? '  STALLED (>5m)' : ''),
        )
      : ['  None observed']),
    'Recent reasoning and tools:',
    ...(snapshot.recentEvents.length
      ? snapshot.recentEvents.map(({ at, text }) => '  ' + at + '  ' + redactInspectionText(text))
      : ['  None observed']),
    'MCP calls / errors:',
    ...(snapshot.mcpTools?.length
      ? snapshot.mcpTools.map(
          ({ server, calls, errors }) => '  ' + redactInspectionText(server) + ': ' + calls + ' / ' + errors,
        )
      : [snapshot.mcpTools ? '  None observed' : '  Unreported']),
    'Workspace diff:',
    ...(snapshot.diff
      ? [
          ...snapshot.diff.files.map(({ path, change }) => '  ' + redactInspectionText(change + ' ' + path)),
          ...(snapshot.diff.truncated
            ? ['  Additional files omitted']
            : snapshot.diff.files.length
              ? []
              : ['  No file changes observed']),
        ]
      : ['  Unavailable']),
    'Steering:',
    ...(directives.length
      ? directives.map(
          ({ seq, mode, sender, status, acknowledgedAt, note }) =>
            '  #' +
            seq +
            ' ' +
            mode +
            '  ' +
            status +
            '  ' +
            sender +
            (acknowledgedAt ? '  ' + acknowledgedAt : '') +
            (note ? '  ' + note : ''),
        )
      : ['  No directives']),
  ].join('\n')

export const makeInspectCommand = () =>
  Command.make(
    'inspect',
    { name: Argument.String('run'), json: Flag.Boolean('json').pipe(Flag.withDefault(false)) },
    ({ name, json }) =>
      Effect.gen(function* () {
        const { resolved } = yield* AgentctlContext
        const result = yield* runClient((client, signal) => client.inspect(signal), name)
        const safe = { ...result, directives: result.directives.map(safeDirective) }
        console.log(json || resolved.output === 'json' ? JSON.stringify(safe, null, 2) : renderInspection(safe))
      }),
  ).pipe(Command.withDescription('Inspect an AgentRun’s progress, workspace changes, tools, and steering queue.'))

export const makeSteerCommand = () =>
  Command.make(
    'steer',
    {
      name: Argument.String('run'),
      mode: Flag.Literals('mode', steeringModeSchema.options).pipe(Flag.withDefault('steer')),
      message: Flag.optional(Flag.String('message')),
      wait: Flag.Boolean('wait').pipe(Flag.withDefault(false)),
      timeout: Flag.Int('timeout').pipe(
        Flag.withDefault(30),
        Flag.withDescription('Seconds to wait for application (1–3600).'),
      ),
    },
    ({ name, mode, message, wait, timeout }) =>
      Effect.gen(function* () {
        const input = steeringInputSchema.safeParse({ mode, message: Option.getOrUndefined(message) })
        if (!input.success)
          return yield* Effect.fail(validationError(input.error.issues[0]?.message ?? 'Invalid directive'))
        if (!(timeout >= 1 && timeout <= 3600))
          return yield* Effect.fail(validationError('--timeout must be 1–3600 seconds'))
        const result = yield* runClient(async (client, signal) => {
          let directive = await client.steer(input.data, signal)
          if (!wait) return { directive, timedOut: false }
          const timeoutSignal = AbortSignal.timeout(timeout * 1000)
          const deadline = AbortSignal.any([signal, timeoutSignal])
          try {
            while (directive.status !== 'applied' && directive.status !== 'rejected') {
              const latest = (await client.list(deadline)).find(({ id }) => id === directive.id)
              if (!latest) throw new Error('Directive is no longer in the steering queue: ' + directive.id)
              directive = latest
              if (directive.status === 'applied' || directive.status === 'rejected') break
              await sleep(500, undefined, { signal: deadline })
            }
          } catch (error) {
            if (!timeoutSignal.aborted || signal.aborted) throw error
            return { directive, timedOut: true }
          }
          return { directive, timedOut: false }
        }, name)
        console.log(JSON.stringify(safeDirective(result.directive), null, 2))
        if (result.timedOut)
          return yield* Effect.fail(
            asAgentctlError(new Error('Timed out waiting for acknowledgement; the directive was enqueued')),
          )
        if (result.directive.status === 'rejected')
          return yield* Effect.fail(asAgentctlError(new Error('Runner rejected the steering directive')))
      }),
  ).pipe(Command.withDescription('Send a steering directive to a running AgentRun without replacing its workspace.'))
