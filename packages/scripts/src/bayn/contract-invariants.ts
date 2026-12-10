import { Glob } from 'bun'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseSync } from 'oxc-parser'

const CLICKHOUSE_MUTATION_SQL =
  /\b(?:CREATE|ALTER|DROP|TRUNCATE|OPTIMIZE)\s+(?:TABLE|DATABASE|VIEW)\b|\bINSERT\s+INTO\b/i
const SIGNAL_HANDLER_METHODS = new Set(['on', 'once', 'addListener'])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const lineAtOffset = (text: string, offset: number): number => {
  let line = 1
  for (let index = 0; index < offset && index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) line += 1
  }
  return line
}

const walkAst = (node: unknown, visit: (node: Record<string, unknown>) => boolean | void): void => {
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, visit)
    return
  }
  if (!isRecord(node)) return
  if (typeof node['type'] === 'string') {
    const descend = visit(node)
    if (descend === false) return
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'type' || key === 'start' || key === 'end') continue
    walkAst(value, visit)
  }
}

const FUNCTION_BOUNDARY_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'])

const containsYieldInSameFunction = (node: unknown): boolean => {
  let found = false
  walkAst(node, (current) => {
    if (found) return false
    if (current['type'] === 'YieldExpression') {
      found = true
      return false
    }
    if (FUNCTION_BOUNDARY_TYPES.has(String(current['type']))) return false
    return undefined
  })
  return found
}

const findTryCatchWrappingYieldInProgram = (program: unknown, text: string): number[] => {
  const violations: number[] = []
  walkAst(program, (node) => {
    if (node['type'] === 'TryStatement' && node['handler'] != null && containsYieldInSameFunction(node['block'])) {
      const start = typeof node['start'] === 'number' ? node['start'] : 0
      violations.push(lineAtOffset(text, start))
    }
  })
  return violations
}

export const findTryCatchWrappingYield = (filename: string, text: string): number[] =>
  findTryCatchWrappingYieldInProgram(parseSync(filename, text).program, text)

const findTypedJsonAssertionsInProgram = (program: unknown, text: string): number[] => {
  const violations: number[] = []
  walkAst(program, (node) => {
    if (node['type'] !== 'CallExpression') return
    const callee = node['callee']
    const typeArgs = node['typeArguments']
    if (
      isRecord(callee) &&
      callee['type'] === 'MemberExpression' &&
      isRecord(callee['property']) &&
      callee['property']['name'] === 'json' &&
      isRecord(typeArgs) &&
      Array.isArray(typeArgs['params']) &&
      typeArgs['params'].length > 0
    ) {
      const start = typeof node['start'] === 'number' ? node['start'] : 0
      violations.push(lineAtOffset(text, start))
    }
  })
  return violations
}

export const findTypedJsonAssertions = (filename: string, text: string): number[] =>
  findTypedJsonAssertionsInProgram(parseSync(filename, text).program, text)

const findProcessSignalHandlersInProgram = (program: unknown, text: string): number[] => {
  const violations: number[] = []
  walkAst(program, (node) => {
    if (node['type'] !== 'CallExpression') return
    const callee = node['callee']
    if (
      isRecord(callee) &&
      callee['type'] === 'MemberExpression' &&
      isRecord(callee['object']) &&
      callee['object']['type'] === 'Identifier' &&
      callee['object']['name'] === 'process' &&
      isRecord(callee['property']) &&
      SIGNAL_HANDLER_METHODS.has(String(callee['property']['name']))
    ) {
      const start = typeof node['start'] === 'number' ? node['start'] : 0
      violations.push(lineAtOffset(text, start))
    }
  })
  return violations
}

export const findProcessSignalHandlers = (filename: string, text: string): number[] =>
  findProcessSignalHandlersInProgram(parseSync(filename, text).program, text)

const findRunPromiseCatchInProgram = (
  program: unknown,
  text: string,
  options: { readonly effectOnly?: boolean } = {},
): number[] => {
  const violations: number[] = []
  walkAst(program, (node) => {
    if (node['type'] !== 'CallExpression') return
    const callee = node['callee']
    if (
      isRecord(callee) &&
      callee['type'] === 'MemberExpression' &&
      isRecord(callee['property']) &&
      callee['property']['name'] === 'catch' &&
      isRecord(callee['object']) &&
      callee['object']['type'] === 'CallExpression' &&
      isRecord(callee['object']['callee']) &&
      callee['object']['callee']['type'] === 'MemberExpression' &&
      isRecord(callee['object']['callee']['property']) &&
      callee['object']['callee']['property']['name'] === 'runPromise'
    ) {
      if (options.effectOnly) {
        const receiver = callee['object']['callee']['object']
        if (!isRecord(receiver) || receiver['type'] !== 'Identifier' || receiver['name'] !== 'Effect') {
          return
        }
      }
      const start = typeof node['start'] === 'number' ? node['start'] : 0
      violations.push(lineAtOffset(text, start))
    }
  })
  return violations
}

export const findRunPromiseCatch = (
  filename: string,
  text: string,
  options: { readonly effectOnly?: boolean } = {},
): number[] => findRunPromiseCatchInProgram(parseSync(filename, text).program, text, options)

const findClickhouseMutationSqlInProgram = (program: unknown, text: string): number[] => {
  if (!text.includes('@effect/sql-clickhouse')) return []
  const violations: number[] = []
  walkAst(program, (node) => {
    if (node['type'] === 'Literal' && typeof node['value'] === 'string') {
      if (CLICKHOUSE_MUTATION_SQL.test(node['value'])) {
        const start = typeof node['start'] === 'number' ? node['start'] : 0
        violations.push(lineAtOffset(text, start))
      }
    } else if (
      node['type'] === 'TemplateElement' &&
      isRecord(node['value']) &&
      typeof node['value']['raw'] === 'string'
    ) {
      if (CLICKHOUSE_MUTATION_SQL.test(node['value']['raw'])) {
        const start = typeof node['start'] === 'number' ? node['start'] : 0
        violations.push(lineAtOffset(text, start))
      }
    }
  })
  return violations
}

export const findClickhouseMutationSql = (filename: string, text: string): number[] =>
  text.includes('@effect/sql-clickhouse')
    ? findClickhouseMutationSqlInProgram(parseSync(filename, text).program, text)
    : []

const isProductionBaynSource = (relativePath: string): boolean =>
  !relativePath.endsWith('.test.ts') &&
  !relativePath.includes('test-support') &&
  !relativePath.includes('test-fixtures') &&
  !relativePath.startsWith('testing/')

export const scanBaynSourceText = (rel: string, content: string): string[] => {
  const hasYield = content.includes('yield')
  const hasJson = content.includes('json')
  const hasProcess = content.includes('process')
  const hasRunPromise = content.includes('runPromise')
  const hasClickhouse = content.includes('@effect/sql-clickhouse')

  if (!hasYield && !hasJson && !hasProcess && !hasRunPromise && !hasClickhouse) return []

  const { program } = parseSync(rel, content)
  const violations: string[] = []

  if (hasYield) {
    for (const line of findTryCatchWrappingYieldInProgram(program, content)) {
      violations.push(`${rel}:${line} wraps yield* inside JS try/catch`)
    }
  }
  if (hasJson) {
    for (const line of findTypedJsonAssertionsInProgram(program, content)) {
      violations.push(`${rel}:${line} uses unvalidated .json<T>() type assertion`)
    }
  }
  if (hasProcess) {
    for (const line of findProcessSignalHandlersInProgram(program, content)) {
      violations.push(`${rel}:${line} registers a raw process signal handler`)
    }
  }
  if (hasRunPromise) {
    for (const line of findRunPromiseCatchInProgram(program, content, { effectOnly: true })) {
      violations.push(`${rel}:${line} calls Effect.runPromise(...).catch(...)`)
    }
  }
  if (hasClickhouse) {
    for (const line of findClickhouseMutationSqlInProgram(program, content)) {
      violations.push(`${rel}:${line} contains mutating/DDL SQL in a ClickHouse module`)
    }
  }

  return violations
}

export const scanBaynProductionInvariants = (repoRoot: string): string[] => {
  const srcRoot = resolve(repoRoot, 'services/bayn/src')
  const files = [...new Glob('**/*.ts').scanSync(srcRoot)].filter(isProductionBaynSource).sort()
  const violations: string[] = []

  for (const rel of files) {
    const content = readFileSync(resolve(srcRoot, rel), 'utf8')
    violations.push(...scanBaynSourceText(rel, content))
  }

  return violations
}
