import { resolve } from 'node:path'

import {
  runIsolatedFormalTypeScriptChecks,
  runLeanFormalValidation,
  runPostgresAdmission,
  runPostgresShards,
} from './lean-orchestrator'

const usage = `Usage:
  bun services/bayn/tools/formal/orchestrate-lean.ts check-ts [--service-dir <dir>]
  bun services/bayn/tools/formal/orchestrate-lean.ts verify:formal [--formal-dir <dir>]
  bun services/bayn/tools/formal/orchestrate-lean.ts postgres-shards --file <path> --test-name-pattern <regex> [--timeout <ms>]
  bun services/bayn/tools/formal/orchestrate-lean.ts postgres-admission --system-file <path> --system-pattern <regex> --db-file <path>... [--timeout <ms>]`

const parseFlags = (args: readonly string[]): Map<string, string[]> => {
  const flags = new Map<string, string[]>()
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]
    if (token === undefined || !token.startsWith('--')) {
      throw new Error(`Unexpected positional argument: ${token ?? ''}`)
    }
    const value = args[index + 1]
    if (value === undefined) {
      throw new Error(`Missing value for flag ${token}`)
    }
    index += 1
    const existing = flags.get(token) ?? []
    existing.push(value)
    flags.set(token, existing)
  }
  return flags
}

const singleFlag = (flags: Map<string, string[]>, name: string): string | undefined => {
  const values = flags.get(name)
  if (values === undefined || values.length === 0) return undefined
  if (values.length > 1) throw new Error(`Flag ${name} may only be specified once`)
  return values[0]
}

const requireFlag = (flags: Map<string, string[]>, name: string): string => {
  const value = singleFlag(flags, name)
  if (value === undefined || value.trim() === '') {
    throw new Error(`Missing required flag ${name}`)
  }
  return value
}

const main = async (): Promise<number> => {
  const [command, ...rest] = process.argv.slice(2)
  if (command === undefined) {
    console.error(usage)
    return 2
  }
  const flags = parseFlags(rest)
  const serviceDir = resolve(import.meta.dir, '../..')

  if (command === 'check-ts') {
    const dir = singleFlag(flags, '--service-dir') ?? serviceDir
    return runIsolatedFormalTypeScriptChecks({ serviceDir: dir })
  }

  if (command === 'verify:formal') {
    const formalDir = singleFlag(flags, '--formal-dir') ?? resolve(serviceDir, 'formal')
    return runLeanFormalValidation({ formalDir })
  }

  if (command === 'postgres-shards') {
    const file = requireFlag(flags, '--file')
    const pattern = requireFlag(flags, '--test-name-pattern')
    const timeoutRaw = singleFlag(flags, '--timeout')
    const timeoutMs = timeoutRaw === undefined ? 15_000 : Number(timeoutRaw)
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000) {
      throw new Error(`Invalid --timeout value: ${timeoutRaw}`)
    }
    return runPostgresShards({ file, pattern, timeoutMs })
  }

  if (command === 'postgres-admission') {
    const systemFile = requireFlag(flags, '--system-file')
    const systemPattern = requireFlag(flags, '--system-pattern')
    const dbFiles = flags.get('--db-file') ?? []
    if (dbFiles.length === 0) {
      throw new Error('At least one --db-file is required')
    }
    const timeoutRaw = singleFlag(flags, '--timeout')
    const timeoutMs = timeoutRaw === undefined ? 15_000 : Number(timeoutRaw)
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000) {
      throw new Error(`Invalid --timeout value: ${timeoutRaw}`)
    }
    return runPostgresAdmission({ systemFile, systemPattern, dbFiles, timeoutMs })
  }

  console.error(`Unknown subcommand: ${command}\n${usage}`)
  return 2
}

const exitCode = await main()
process.exit(exitCode)
