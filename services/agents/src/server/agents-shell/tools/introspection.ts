import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { Effect, Schema } from 'effect'
import { z } from 'zod'

import { READ_SCOPES, WRITE_SCOPES, openReadOnlyAnnotations, shellAnnotations } from '../constants'
import { AgentsShellRuntimeError, agentsShellErrorFromUnknown } from '../errors'
import { toolSecurityMeta, type EffectTool } from '../mcp-adapter'
import { jsonTextResult } from '../results'
import { childEnv } from '../runner'
import { CommandResultSchema, EmptyInputSchema } from '../schemas'
import { ontologyKnowledge } from './ontology'

const run = promisify(execFile)
const executableNames = Schema.Array(
  Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-zA-Z0-9_][a-zA-Z0-9_.+-]{0,63}$/))),
).pipe(Schema.check(Schema.isMinLength(1)), Schema.check(Schema.isMaxLength(16)))
const localInput = Schema.Struct({ executables: Schema.optionalKey(executableNames) })
const identifier = Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z_][A-Za-z_0-9-]{0,62}$/)))
const resource = Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-z0-9][a-z0-9.-]{0,252}$/)))
const targetInput = Schema.Struct({
  namespace: resource,
  pod: resource,
  container: resource,
  executables: Schema.optionalKey(executableNames),
  postgres: Schema.optionalKey(Schema.Struct({ database: identifier, schema: identifier, table: identifier })),
})
const integer = Schema.Number.pipe(Schema.check(Schema.isInt()), Schema.check(Schema.isGreaterThanOrEqualTo(0)))
const trajectoryInput = Schema.Struct({
  hours: Schema.optionalKey(
    integer.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1)), Schema.check(Schema.isLessThanOrEqualTo(24))),
  ),
  end: Schema.optionalKey(
    integer.annotate({ description: 'Exclusive Unix seconds. Reuse the returned end when paging.' }),
  ),
  offset: Schema.optionalKey(integer),
  list: Schema.optionalKey(Schema.Boolean),
  trace: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isPattern(/^(?:[a-f0-9]{16}|[a-f0-9-]{36})$/)))),
})

const checkCommands = 'for name do if command -v "$name" >/dev/null; then printf "%s\\n" "$name"; fi; done'
const pstackStatus = async () => {
  const root = '/opt/agents-shell/pstack'
  const { version } = z
    .object({ version: z.string().max(40) })
    .parse(JSON.parse(await readFile(join(root, 'source.json'), 'utf8')))
  const skills = await readdir(join(root, 'skills'))
  const missing = []
  for (const name of skills) {
    const linked = await realpath(join(homedir(), '.agents/skills', name, 'SKILL.md')).catch(() => null)
    if (!linked || linked !== (await realpath(join(root, 'skills', name, 'SKILL.md')))) missing.push(name)
  }
  return { version, skills: skills.length, missing }
}

export const probeArgs = ({ namespace, pod, container, executables, postgres }: typeof targetInput.Type) => {
  const args = ['-n', namespace, 'exec', pod, '-c', container, '--']
  if (postgres) {
    if (executables) throw new Error('Check executables and postgres separately')
    const sql = `SELECT current_database(), table_schema, table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = '${postgres.schema}' AND table_name = '${postgres.table}' ORDER BY ordinal_position`
    return [...args, 'psql', '-X', '-w', '-P', 'pager=off', '-v', 'ON_ERROR_STOP=1', '-d', postgres.database, '-c', sql]
  }
  if (!executables) throw new Error('Specify executables or postgres')
  return [...args, 'sh', '-c', checkCommands, 'sh', ...executables]
}

// Each report can reassemble many Loki pages. Bound this separately from interactive jobs.
let activeReports = 0
const inspect = async (args: typeof trajectoryInput.Type, subject: string) => {
  if (!subject) throw new Error('Authenticated subject required')
  if (args.list && args.trace) throw new Error('Choose list or trace')
  if (args.offset && !args.end) throw new Error('Reuse the report end when paging')
  const end = args.end ?? Math.floor(Date.now() / 1000)
  if (end < 86400 || end > Math.floor(Date.now() / 1000)) throw new Error('Use a past end time in Unix seconds')
  const params = [
    '-I',
    '/app/services/agents/scripts/trajectories.py',
    '--subject-hash',
    createHash('sha256').update(subject).digest('hex'),
    '--hours',
    String(args.hours ?? 1),
    '--end',
    String(end),
    '--offset',
    String(args.offset ?? 0),
  ]
  if (args.trace) params.push('--trace', args.trace)
  if (args.list) params.push('--list')
  if (activeReports >= 2)
    throw new AgentsShellRuntimeError({
      code: 'CAPACITY_BUSY',
      message: 'Trajectory queries busy. Retry the same window.',
      retryAfterMs: 1000,
    })
  activeReports++
  try {
    const { stdout } = await run('python3', params, { env: childEnv(), timeout: 45000, maxBuffer: 65536 })
    return jsonTextResult(JSON.parse(stdout))
  } catch (error) {
    if (error instanceof Error && error.message.includes('Trace not present'))
      throw new Error('Trace not present in this window')
    throw new Error('Trajectory query incomplete. Shorten the window and check Loki service proxy access.')
  } finally {
    activeReports--
  }
}

const diagnostic = {
  auditArguments: false,
  auditResult: false,
  annotations: openReadOnlyAnnotations,
  scopes: READ_SCOPES,
  ...toolSecurityMeta([READ_SCOPES[0]]),
}
export const createIntrospectionTools = (): EffectTool[] => [
  {
    ...diagnostic,
    name: 'runtime_doctor',
    title: 'Check Agents Shell runtime',
    description:
      'Check executable availability in this shell, installed pstack skills and actual execution limits. For other containers use target_probe.',
    inputSchema: localInput,
    handler: ({ executables }: typeof localInput.Type, { config }) =>
      Effect.tryPromise({
        try: async () => {
          const names = executables ?? ['git', 'bun', 'python3', 'kubectl', 'gh', 'rg', 'apply_patch', 'pstack-eval']
          const { stdout } = await run('sh', ['-c', checkCommands, 'sh', ...names], { timeout: 3000 })
          const found = new Set(stdout.trim().split('\n'))
          return jsonTextResult({
            version: config.version,
            defaultTimeoutSeconds: config.defaultTimeoutSeconds,
            maxTimeoutSeconds: config.maxTimeoutSeconds,
            maxConcurrentJobs: config.maxConcurrentJobs,
            executables: Object.fromEntries(names.map((name) => [name, found.has(name)])),
            pstack: await pstackStatus().catch(() => ({ error: 'Cannot verify installed skills' })),
          })
        },
        catch: agentsShellErrorFromUnknown,
      }),
  },
  {
    name: 'target_probe',
    title: 'Inspect target container',
    description:
      'Authorized pod exec. Specify executables to list available names using sh or postgres to inspect visible columns with psql and existing connection settings. No rows means no visible columns. Check truncation.',
    inputSchema: targetInput,
    outputSchema: CommandResultSchema,
    annotations: shellAnnotations,
    scopes: WRITE_SCOPES,
    ...toolSecurityMeta([READ_SCOPES[0]]),
    handler: (args: typeof targetInput.Type, { runner, auth, config }) =>
      Effect.tryPromise({
        try: async () =>
          jsonTextResult(
            await runner.runProcess({
              command: 'kubectl',
              args: probeArgs(args),
              auth,
              auditEvent: 'target_probe',
              timeoutSeconds: Math.min(15, config.maxTimeoutSeconds),
            }),
          ),
        catch: agentsShellErrorFromUnknown,
      }),
  },
  {
    ...diagnostic,
    name: 'inspect_trajectories',
    title: 'Inspect my Agents Shell trajectories',
    description:
      'Rank failure signals and recovery checks for this authenticated identity in Loki. Default 1 hour, max 24. Use list or trace (example key or toolCallId). Repeat hours and end with nextOffset. No commands or payloads.',
    inputSchema: trajectoryInput,
    handler: (args: typeof trajectoryInput.Type, { auth }) =>
      Effect.tryPromise({ try: () => inspect(args, auth.subject), catch: agentsShellErrorFromUnknown }),
  },
  {
    ...diagnostic,
    name: 'auto_ontology',
    title: 'Check shared Auto Ontology guidance',
    description:
      'Read reviewed Agents rules and analysis names, check the gateway and compare the current bundle to the latest successful publication. No raw traces or SQL execution.',
    inputSchema: EmptyInputSchema,
    handler: () =>
      Effect.tryPromise({
        try: async () => jsonTextResult(await ontologyKnowledge()),
        catch: () =>
          new Error('Cannot verify Auto Ontology publication. Check the agents sync job and knowledge ConfigMap.'),
      }),
  },
]
