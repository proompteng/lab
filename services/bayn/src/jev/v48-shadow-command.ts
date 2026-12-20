import {
  Clock,
  Config,
  Context,
  Effect,
  FileSystem,
  Layer,
  Pull,
  Redacted,
  Schema,
  type Scope,
  Stdio,
  Stream,
} from 'effect'

import { PostgresClientLive } from '../db/postgres-client'
import { IsoDateSchema } from '../schemas'
import { JevClient, V48ShadowJevClientLive, JevError } from './client'
import { JevContractError, JevFailure } from './contract'
import { JevHttpClientLive } from './http'
import { v48DeterministicCoreIdentity as identity, v48DeterministicCoreProtocolDocument as protocol } from './protocol'
import { makeV48ShadowRuntime, type V48ShadowFeed } from './v48-runtime'
import { v48Failure, v48Hash } from './v48-source'

const usage =
  'bayn-control-study --v48-shadow --identity | --settle <native-day.json> | --replay <date> <minute> | --cut <cut.json> --allow-jev'

const parse = (args: readonly string[]) => {
  const [mode, value, last] = args
  if (args.length === 1 && mode === '--identity') return { mode } as const
  if (args.length === 1 && mode === '--help') return { mode } as const
  if (value === undefined || value.trim() === '' || value.startsWith('--')) return null
  if (args.length === 2 && mode === '--settle') return { mode, path: value } as const
  if (args.length !== 3 || last === undefined) return null
  if (mode === '--cut' && last === '--allow-jev') return { mode, path: value } as const
  if (mode === '--replay' && Schema.is(IsoDateSchema)(value) && /^(0|[1-9]\d{0,2})$/.test(last) && Number(last) < 390)
    return { mode, date: value, minute: Number(last) } as const
  return null
}

const print = (stdio: Stdio.Stdio, message: unknown) =>
  Stream.run(Stream.make(JSON.stringify(message) + '\n'), stdio.stdout({ endOnDone: false }))

// The isolated IEX owner reads one message and returns one observed snapshot per line.
// Send only the provider's wire fields, never the expected acknowledgment or any order request.
export const makeV48FeedBridge = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  const pull = yield* Stream.toPull(stdio.stdin.pipe(Stream.decodeText(), Stream.splitLines, Stream.rechunk(1)))
  let poisoned = false
  const exchange = (message: unknown) =>
    Effect.gen(function* () {
      if (poisoned) return yield* v48Failure('v48 feed bridge closed after interrupted or failed exchange')
      poisoned = true
      yield* print(stdio, message)
      const line = yield* pull.pipe(Pull.catchDone(() => Effect.void))
      if (line === undefined) {
        poisoned = false
        return null
      }
      const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(line[0])
      poisoned = false
      return decoded
    }).pipe(
      Effect.mapError((cause) => (cause instanceof JevContractError ? cause : v48Failure('Invalid v48 feed exchange'))),
    )
  return {
    change: ({ action, bars, quotes, trades }) => exchange({ action, bars, quotes, trades }),
    readOpen: (symbols) => exchange({ action: 'read_open', symbols }),
  } satisfies V48ShadowFeed
})

const postgres = (readOnly: boolean) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const url = yield* Config.Redacted('BAYN_V48_SHADOW_POSTGRES_URL')
      const address = yield* Effect.try({
        try: () => new URL(Redacted.value(url)),
        catch: () => v48Failure('Invalid shadow database address'),
      })
      const local = ['localhost', '127.0.0.1', '[::1]'].includes(address.hostname)
      if (!['postgres:', 'postgresql:'].includes(address.protocol) || address.search !== '' || address.hash !== '')
        return yield* v48Failure('Expected a PostgreSQL shadow database URL without overrides')
      const caPath = local ? '' : yield* Config.NonEmptyString('BAYN_V48_SHADOW_POSTGRES_CA_PATH')
      return PostgresClientLive(
        { operationTimeoutMs: 15000, postgres: { url, tls: !local, caPath } },
        { maxConnections: 2, applicationName: 'bayn-v48-shadow', readOnly },
      )
    }),
  )

const buildDefaultEntryClient = (): Effect.Effect<
  typeof JevClient.Service,
  Config.ConfigError | JevError,
  Scope.Scope
> =>
  Effect.gen(function* () {
    const key = yield* Config.Redacted('BAYN_V48_SHADOW_JEV_API_KEY')
    const proxy = yield* Config.NonEmptyString('BAYN_EGRESS_PROXY')
    const context = yield* Layer.build(
      V48ShadowJevClientLive(key, protocol.jev.maxBudgetMs).pipe(Layer.provide(JevHttpClientLive(proxy))),
    )
    return Context.get(context, JevClient)
  })

// Missing entry credentials, provider startup and network delays cannot defer an exit or a stop plan.
export const makeV48EntryClient = (
  buildClient: () => Effect.Effect<
    typeof JevClient.Service,
    Config.ConfigError | JevError,
    Scope.Scope
  > = buildDefaultEntryClient,
): typeof JevClient.Service => ({
  evaluate: (request, budgetMs) =>
    Effect.gen(function* () {
      if (!Number.isSafeInteger(budgetMs) || budgetMs <= 0 || budgetMs > protocol.jev.maxBudgetMs)
        return yield* new JevError({ failure: JevFailure.Request, message: 'Invalid shadow entry budget' })
      const deadline = (yield* Clock.currentTimeMillis) + budgetMs
      const client = yield* buildClient()
      const remaining = Math.min(budgetMs, deadline - (yield* Clock.currentTimeMillis))
      if (remaining <= 0) return yield* new JevError({ failure: JevFailure.Timeout, message: 'Entry window closed' })
      return yield* client.evaluate(request, remaining)
    }).pipe(
      Effect.scoped,
      Effect.mapError((cause) =>
        cause instanceof JevError
          ? cause
          : new JevError({
              failure: JevFailure.Request,
              message: 'Missing shadow entry configuration',
              cause: Redacted.make(cause),
            }),
      ),
    ),
})

const entryClient = makeV48EntryClient()

export const runV48ShadowCommand = (args: readonly string[]) =>
  Effect.gen(function* () {
    const command = parse(args)
    if (command === null) return yield* v48Failure(usage)
    const stdio = yield* Stdio.Stdio
    if (command.mode === '--help') return yield* Stream.run(Stream.make(usage + '\n'), stdio.stdout())
    if (command.mode === '--identity') return yield* print(stdio, identity)
    const program = Effect.gen(function* () {
      const runtime = yield* makeV48ShadowRuntime
      if (command.mode === '--replay') {
        const decision = yield* runtime.replay(command.date, command.minute)
        return yield* print(stdio, { decisionHash: v48Hash(decision), decision })
      }
      const fs = yield* FileSystem.FileSystem
      if ((yield* fs.stat(command.path)).size > 16n * 1024n * 1024n) return yield* v48Failure('Oversized v48 input')
      const input = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(
        yield* fs.readFileString(command.path),
      )
      if (command.mode === '--settle') return yield* print(stdio, yield* runtime.settle(input))
      const feed = yield* makeV48FeedBridge
      const result = yield* runtime.run(input, feed).pipe(Effect.provideService(JevClient, entryClient))
      return yield* print(stdio, result)
    })
    return yield* Layer.build(postgres(command.mode === '--replay')).pipe(
      Effect.flatMap((context) => program.pipe(Effect.provideContext(context))),
      Effect.mapError((cause) =>
        v48Failure(
          cause instanceof JevContractError ? cause.message : 'v48 shadow command failed',
          Redacted.make(cause),
        ),
      ),
    )
  }).pipe(Effect.scoped)
