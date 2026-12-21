import { createHash, hash } from 'node:crypto'
import { types } from 'node:util'

import { Result } from 'effect'

import { isFrozenEvidence } from './immutable-evidence'

export const sha256 = (value: string | Uint8Array): string => hash('sha256', value, 'hex')

const frozenCanonicalHashes = new WeakMap<object, string>()
const verifiedFrozenCanonical = new WeakSet<object>()

const hasEnumerableOwnProperty = (value: object, key: PropertyKey): boolean =>
  Object.prototype.propertyIsEnumerable.call(value, key)
const CANONICAL_CHUNK_SIZE = 32_768

const needsJsonEscape = (value: string): boolean => {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 32 || code === 34 || code === 92) return true
  }
  return false
}

const isSortedStrings = (keys: readonly string[]): boolean => {
  for (let index = 1; index < keys.length; index++) {
    const previous = keys[index - 1]
    const current = keys[index]
    if (previous !== undefined && current !== undefined && previous > current) return false
  }
  return true
}

// JSON escapes quotes, backslashes, and code points below U+0020 in well-formed strings.
const quoteCanonicalString = (value: string): string => (needsJsonEscape(value) ? JSON.stringify(value) : `"${value}"`)

interface CanonicalWriter {
  write: (chunk: string) => void
}

type CanonicalJsonValidationReason =
  | 'cycle'
  | 'invalid-unicode-key'
  | 'invalid-unicode-surrogate'
  | 'non-data-property'
  | 'non-dense-array'
  | 'non-finite-number'
  | 'non-json-type'
  | 'non-plain-object'
  | 'symbol-key'

type CanonicalJsonIntrospectionOperation =
  | 'array-classification'
  | 'array-length'
  | 'enumerable-own-keys'
  | 'own-keys'
  | 'property-descriptor'
  | 'prototype'

interface CanonicalJsonValidationFailure {
  readonly _tag: 'CanonicalJsonFailure'
  readonly path: string
  readonly reason: CanonicalJsonValidationReason
  readonly actualType: string
}

interface CanonicalJsonIntrospectionFailure {
  readonly _tag: 'CanonicalJsonFailure'
  readonly path: string
  readonly reason: 'introspection-failed'
  readonly actualType: 'array' | 'object'
  readonly operation: CanonicalJsonIntrospectionOperation
  readonly cause: unknown
}

interface CanonicalJsonHashFailure {
  readonly _tag: 'CanonicalJsonFailure'
  readonly path: '$'
  readonly reason: 'sha256-failed'
  readonly actualType: 'canonical-json'
  readonly operation: 'sha256'
  readonly cause: unknown
}

export type CanonicalJsonFailure =
  | CanonicalJsonValidationFailure
  | CanonicalJsonIntrospectionFailure
  | CanonicalJsonHashFailure

export type CanonicalHashFailure = CanonicalJsonFailure

export const renderCanonicalJsonFailure = (failure: CanonicalJsonFailure): string => {
  switch (failure.reason) {
    case 'introspection-failed':
    case 'sha256-failed':
      return `${failure.reason} at ${failure.path} (${failure.actualType}; ${failure.operation})`
    default:
      return `${failure.reason} at ${failure.path} (${failure.actualType})`
  }
}

class CanonicalJsonError extends Error {
  constructor(readonly failure: CanonicalJsonFailure) {
    super(renderCanonicalJsonFailure(failure))
  }
}

// Successful serialization needs no diagnostic strings; each call owns its path segments.
type CanonicalJsonPath = (string | number)[]

const renderCanonicalJsonPath = (path: readonly (string | number)[]): string =>
  '$' + path.map((key) => (typeof key === 'number' ? `[${key}]` : `.${key}`)).join('')

const validationFailure = (
  path: CanonicalJsonPath,
  reason: CanonicalJsonValidationReason,
  actualType: string,
): never => {
  throw new CanonicalJsonError({
    _tag: 'CanonicalJsonFailure',
    path: renderCanonicalJsonPath(path),
    reason,
    actualType,
  })
}

const inspect = <A>(
  path: CanonicalJsonPath,
  actualType: CanonicalJsonIntrospectionFailure['actualType'],
  operation: CanonicalJsonIntrospectionOperation,
  evaluate: () => A,
): A => {
  try {
    return evaluate()
  } catch (cause) {
    throw new CanonicalJsonError({
      _tag: 'CanonicalJsonFailure',
      path: renderCanonicalJsonPath(path),
      reason: 'introspection-failed',
      actualType,
      operation,
      cause,
    })
  }
}

const dataProperty = (
  value: object,
  key: PropertyKey,
  path: CanonicalJsonPath,
  actualType: CanonicalJsonIntrospectionFailure['actualType'],
): unknown => {
  let descriptor: PropertyDescriptor | undefined
  try {
    descriptor = Object.getOwnPropertyDescriptor(value, key)
  } catch (cause) {
    throw new CanonicalJsonError({
      _tag: 'CanonicalJsonFailure',
      path: renderCanonicalJsonPath(path),
      reason: 'introspection-failed',
      actualType,
      operation: 'property-descriptor',
      cause,
    })
  }
  return descriptor?.enumerable === true && 'value' in descriptor
    ? descriptor.value
    : validationFailure(path, 'non-data-property', `${actualType}-property`)
}

const canonicalArrayKeys = (value: readonly unknown[], path: CanonicalJsonPath): string[] => {
  const length = inspect(path, 'array', 'array-length', () => value.length)
  const enumerableKeys = inspect(path, 'array', 'enumerable-own-keys', () => Object.keys(value))
  const ownKeys = inspect(path, 'array', 'own-keys', () => Reflect.ownKeys(value))
  if (
    !Number.isSafeInteger(length) ||
    length < 0 ||
    enumerableKeys.length !== length ||
    enumerableKeys.some((key, index) => key !== String(index)) ||
    ownKeys.some(
      (key) => key !== 'length' && (typeof key !== 'string' || !/^(?:0|[1-9]\d*)$/.test(key) || Number(key) >= length),
    )
  )
    return validationFailure(path, 'non-dense-array', 'array')
  return enumerableKeys
}

const canonicalObjectKeys = (value: object, path: CanonicalJsonPath): string[] => {
  const prototype = inspect(path, 'object', 'prototype', () => Object.getPrototypeOf(value))
  if (prototype !== Object.prototype && prototype !== null) return validationFailure(path, 'non-plain-object', 'object')
  const keys = inspect(path, 'object', 'own-keys', () => Reflect.ownKeys(value))
  if (!keys.every((key) => typeof key === 'string')) return validationFailure(path, 'symbol-key', 'object')
  return keys.sort()
}

const assertDenseNonProxyArray = (value: readonly unknown[], path: CanonicalJsonPath): number => {
  const length = value.length
  if (
    !Number.isSafeInteger(length) ||
    length < 0 ||
    Object.getOwnPropertySymbols(value).length !== 0 ||
    Object.getOwnPropertyNames(value).length !== length + 1
  ) {
    return validationFailure(path, 'non-dense-array', 'array')
  }
  for (let index = 0; index < length; index++) {
    if (!hasEnumerableOwnProperty(value, index)) {
      return validationFailure(path, 'non-dense-array', 'array')
    }
  }
  return length
}

const canonicalNonProxyObjectKeys = (value: object, path: CanonicalJsonPath): string[] => {
  const prototype: unknown = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return validationFailure(path, 'non-plain-object', 'object')
  if (Object.getOwnPropertySymbols(value).length !== 0) return validationFailure(path, 'symbol-key', 'object')
  const keys = Object.getOwnPropertyNames(value)
  if (keys.length > 1 && !isSortedStrings(keys)) keys.sort()
  return keys
}

const serializeProxyArray = (
  value: readonly unknown[],
  ancestors: Set<object>,
  path: CanonicalJsonPath,
  quotedKeys: Map<string, string>,
  writer: CanonicalWriter,
): void => {
  if (ancestors.has(value)) validationFailure(path, 'cycle', 'array')

  const enumerableKeys = canonicalArrayKeys(value, path)

  ancestors.add(value)
  writer.write('[')
  for (let index = 0; index < enumerableKeys.length; index++) {
    const key = enumerableKeys[index]
    if (key === undefined) continue
    if (index > 0) writer.write(',')
    path.push(Number(key))
    try {
      serializeCanonicalValue(dataProperty(value, key, path, 'array'), ancestors, path, quotedKeys, writer)
    } finally {
      path.pop()
    }
  }
  writer.write(']')
  ancestors.delete(value)
}

const serializeVerifiedFrozenArray = (
  value: readonly unknown[],
  ancestors: Set<object>,
  path: CanonicalJsonPath,
  quotedKeys: Map<string, string>,
  writer: CanonicalWriter,
): void => {
  writer.write('[')
  for (let index = 0; index < value.length; index++) {
    if (index > 0) writer.write(',')
    serializeCanonicalValue(value[index], ancestors, path, quotedKeys, writer)
  }
  writer.write(']')
}

const serializeVerifiedFrozenObject = (
  value: object,
  ancestors: Set<object>,
  path: CanonicalJsonPath,
  quotedKeys: Map<string, string>,
  writer: CanonicalWriter,
): void => {
  const keys = Object.keys(value)
  if (keys.length > 1 && !isSortedStrings(keys)) keys.sort()
  const record = value as Record<string, unknown>
  writer.write('{')
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]
    if (key === undefined) continue
    if (index > 0) writer.write(',')
    let quotedKey = quotedKeys.get(key)
    if (quotedKey === undefined) {
      quotedKey = `${quoteCanonicalString(key)}:`
      quotedKeys.set(key, quotedKey)
    }
    writer.write(quotedKey)
    serializeCanonicalValue(record[key], ancestors, path, quotedKeys, writer)
  }
  writer.write('}')
}

const serializeNonProxyArray = (
  value: readonly unknown[],
  ancestors: Set<object>,
  path: CanonicalJsonPath,
  quotedKeys: Map<string, string>,
  writer: CanonicalWriter,
): void => {
  if (ancestors.has(value)) validationFailure(path, 'cycle', 'array')

  const length = assertDenseNonProxyArray(value, path)

  ancestors.add(value)
  writer.write('[')
  for (let index = 0; index < length; index++) {
    if (index > 0) writer.write(',')
    path.push(index)
    const descriptor = Object.getOwnPropertyDescriptor(value, index)
    if (descriptor === undefined || descriptor.enumerable !== true || !('value' in descriptor)) {
      return validationFailure(path, 'non-data-property', 'array-property')
    }
    serializeCanonicalValue(descriptor.value, ancestors, path, quotedKeys, writer)
    path.pop()
  }
  writer.write(']')
  ancestors.delete(value)
  if (isFrozenEvidence(value)) verifiedFrozenCanonical.add(value)
}

const serializeProxyObject = (
  value: object,
  ancestors: Set<object>,
  path: CanonicalJsonPath,
  quotedKeys: Map<string, string>,
  writer: CanonicalWriter,
): void => {
  if (ancestors.has(value)) validationFailure(path, 'cycle', 'object')

  const keys = canonicalObjectKeys(value, path)

  ancestors.add(value)
  writer.write('{')
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]
    if (key === undefined) continue
    if (!key.isWellFormed()) validationFailure(path, 'invalid-unicode-key', 'string')
    if (index > 0) writer.write(',')
    path.push(key)
    try {
      const item = dataProperty(value, key, path, 'object')
      let quotedKey = quotedKeys.get(key)
      if (quotedKey === undefined) {
        quotedKey = `${quoteCanonicalString(key)}:`
        quotedKeys.set(key, quotedKey)
      }
      writer.write(quotedKey)
      serializeCanonicalValue(item, ancestors, path, quotedKeys, writer)
    } finally {
      path.pop()
    }
  }
  writer.write('}')
  ancestors.delete(value)
}

const serializeNonProxyObject = (
  value: object,
  ancestors: Set<object>,
  path: CanonicalJsonPath,
  quotedKeys: Map<string, string>,
  writer: CanonicalWriter,
): void => {
  if (ancestors.has(value)) validationFailure(path, 'cycle', 'object')

  const keys = canonicalNonProxyObjectKeys(value, path)

  ancestors.add(value)
  writer.write('{')
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]
    if (key === undefined) continue
    let quotedKey = quotedKeys.get(key)
    if (quotedKey === undefined) {
      if (!key.isWellFormed()) validationFailure(path, 'invalid-unicode-key', 'string')
      quotedKey = `${quoteCanonicalString(key)}:`
      quotedKeys.set(key, quotedKey)
    }
    if (index > 0) writer.write(',')
    path.push(key)
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (descriptor === undefined || descriptor.enumerable !== true || !('value' in descriptor)) {
      return validationFailure(path, 'non-data-property', 'object-property')
    }
    writer.write(quotedKey)
    serializeCanonicalValue(descriptor.value, ancestors, path, quotedKeys, writer)
    path.pop()
  }
  writer.write('}')
  ancestors.delete(value)
  if (isFrozenEvidence(value)) verifiedFrozenCanonical.add(value)
}

const serializeCanonicalValue = (
  value: unknown,
  ancestors: Set<object>,
  path: CanonicalJsonPath,
  quotedKeys: Map<string, string>,
  writer: CanonicalWriter,
): void => {
  if (value === null) {
    writer.write('null')
    return
  }
  if (typeof value === 'string') {
    if (!value.isWellFormed()) validationFailure(path, 'invalid-unicode-surrogate', 'string')
    writer.write(quoteCanonicalString(value))
    return
  }
  if (typeof value === 'boolean') {
    writer.write(value ? 'true' : 'false')
    return
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) validationFailure(path, 'non-finite-number', 'number')
    writer.write(String(value))
    return
  }
  if (typeof value !== 'object') return validationFailure(path, 'non-json-type', typeof value)

  if (verifiedFrozenCanonical.has(value)) {
    if (Array.isArray(value)) {
      serializeVerifiedFrozenArray(value, ancestors, path, quotedKeys, writer)
    } else {
      serializeVerifiedFrozenObject(value, ancestors, path, quotedKeys, writer)
    }
    return
  }
  if (types.isProxy(value)) {
    if (inspect(path, 'object', 'array-classification', () => Array.isArray(value))) {
      serializeProxyArray(value as readonly unknown[], ancestors, path, quotedKeys, writer)
    } else {
      serializeProxyObject(value, ancestors, path, quotedKeys, writer)
    }
    return
  }
  if (Array.isArray(value)) {
    serializeNonProxyArray(value, ancestors, path, quotedKeys, writer)
  } else {
    serializeNonProxyObject(value, ancestors, path, quotedKeys, writer)
  }
}

export const canonicalJsonV1Result = (value: unknown): Result.Result<string, CanonicalJsonFailure> => {
  try {
    const chunks: string[] = []
    let buffer = ''
    const writer: CanonicalWriter = {
      write: (chunk) => {
        buffer += chunk
        if (buffer.length >= CANONICAL_CHUNK_SIZE) {
          chunks.push(buffer)
          buffer = ''
        }
      },
    }
    // Reuse only immutable key encodings within this call; every property and value is still inspected.
    serializeCanonicalValue(value, new Set(), [], new Map(), writer)
    if (chunks.length === 0) return Result.succeed(buffer)
    if (buffer.length > 0) chunks.push(buffer)
    return Result.succeed(chunks.join(''))
  } catch (cause) {
    if (cause instanceof CanonicalJsonError) return Result.fail(cause.failure)
    throw cause
  }
}

const equalCanonicalValue = (
  left: unknown,
  right: unknown,
  leftAncestors: Set<object>,
  rightAncestors: Set<object>,
  path: CanonicalJsonPath,
): boolean | undefined => {
  if (left === null || right === null) return left === null && right === null
  if (typeof left !== typeof right) return false
  if (typeof left === 'boolean') return left === right
  if (typeof left === 'number') return Number.isFinite(left) && Number.isFinite(right) && left === right
  if (typeof left === 'string')
    return typeof right === 'string' && left.isWellFormed() && right.isWellFormed() && left === right
  if (typeof left !== 'object' || typeof right !== 'object') return false
  // Reflection traps can depend on traversal order. Defer before invoking one so the original serializers own it.
  if (types.isProxy(left) || types.isProxy(right)) return undefined
  if (leftAncestors.has(left) || rightAncestors.has(right)) return false
  const array = Array.isArray(left)
  if (array !== Array.isArray(right)) return false
  const leftKeys = array ? canonicalArrayKeys(left, path) : canonicalObjectKeys(left, path)
  const rightKeys = array ? canonicalArrayKeys(right as readonly unknown[], path) : canonicalObjectKeys(right, path)
  if (leftKeys.length !== rightKeys.length || leftKeys.some((key, index) => key !== rightKeys[index])) return false
  leftAncestors.add(left)
  rightAncestors.add(right)
  for (const key of leftKeys) {
    if (!array && !key.isWellFormed()) return false
    path.push(array ? Number(key) : key)
    const equal = equalCanonicalValue(
      dataProperty(left, key, path, array ? 'array' : 'object'),
      dataProperty(right, key, path, array ? 'array' : 'object'),
      leftAncestors,
      rightAncestors,
      path,
    )
    path.pop()
    if (equal !== true) return equal
  }
  leftAncestors.delete(left)
  rightAncestors.delete(right)
  return true
}

/** Compare canonical data without allocating its encodings; invalid evidence never compares equal. */
export const canonicalJsonEqualV1 = (left: unknown, right: unknown): boolean => {
  if (left === right && typeof left === 'object' && left !== null && verifiedFrozenCanonical.has(left)) {
    return true
  }
  try {
    const equal = equalCanonicalValue(left, right, new Set(), new Set(), [])
    if (equal !== undefined) return equal
  } catch (cause) {
    if (cause instanceof CanonicalJsonError) return false
    throw cause
  }
  const a = canonicalJsonV1Result(left),
    b = canonicalJsonV1Result(right)
  return Result.isSuccess(a) && Result.isSuccess(b) && a.success === b.success
}

class CanonicalHashError extends Error {
  constructor(readonly failure: CanonicalJsonHashFailure) {
    super(renderCanonicalJsonFailure(failure))
  }
}

const sha256Failure = (cause: unknown): CanonicalJsonHashFailure => ({
  _tag: 'CanonicalJsonFailure',
  path: '$',
  reason: 'sha256-failed',
  actualType: 'canonical-json',
  operation: 'sha256',
  cause,
})

const hashStep = <A>(evaluate: () => A): A => {
  try {
    return evaluate()
  } catch (cause) {
    throw new CanonicalHashError(sha256Failure(cause))
  }
}

export const canonicalHashV1Result = (value: unknown): Result.Result<string, CanonicalHashFailure> => {
  if (typeof value === 'object' && value !== null) {
    const cached = frozenCanonicalHashes.get(value)
    if (cached !== undefined) return Result.succeed(cached)
  }
  try {
    const hasher = hashStep(() => createHash('sha256'))
    let buffer = ''
    const writer: CanonicalWriter = {
      write: (chunk) => {
        buffer += chunk
        if (buffer.length >= CANONICAL_CHUNK_SIZE) {
          const pending = buffer
          buffer = ''
          hashStep(() => hasher.update(pending))
        }
      },
    }
    serializeCanonicalValue(value, new Set(), [], new Map(), writer)
    if (buffer.length > 0) hashStep(() => hasher.update(buffer))
    const digest = hashStep(() => hasher.digest('hex'))
    if (typeof value === 'object' && value !== null && isFrozenEvidence(value)) {
      frozenCanonicalHashes.set(value, digest)
    }
    return Result.succeed(digest)
  } catch (cause) {
    if (cause instanceof CanonicalJsonError || cause instanceof CanonicalHashError) return Result.fail(cause.failure)
    throw cause
  }
}

export const canonicalJsonWithHashV1Result = (
  value: unknown,
): Result.Result<{ readonly body: string; readonly hash: string }, CanonicalHashFailure> => {
  try {
    const hasher = hashStep(() => createHash('sha256'))
    const chunks: string[] = []
    let buffer = ''
    const writer: CanonicalWriter = {
      write: (chunk) => {
        buffer += chunk
        if (buffer.length >= CANONICAL_CHUNK_SIZE) {
          const pending = buffer
          buffer = ''
          chunks.push(pending)
          hashStep(() => hasher.update(pending))
        }
      },
    }
    serializeCanonicalValue(value, new Set(), [], new Map(), writer)
    if (buffer.length > 0) {
      chunks.push(buffer)
      hashStep(() => hasher.update(buffer))
    }
    const body = chunks.length === 0 ? '' : chunks.length === 1 ? (chunks[0] ?? '') : chunks.join('')
    const digest = hashStep(() => hasher.digest('hex'))
    if (typeof value === 'object' && value !== null && isFrozenEvidence(value)) {
      frozenCanonicalHashes.set(value, digest)
    }
    return Result.succeed({ body, hash: digest })
  } catch (cause) {
    if (cause instanceof CanonicalJsonError || cause instanceof CanonicalHashError) return Result.fail(cause.failure)
    throw cause
  }
}

export const stableU128 = (...parts: readonly string[]): bigint => {
  const value = BigInt(`0x${sha256(parts.join('\u001f')).slice(0, 32)}`)
  return value === 0n ? 1n : value
}

export const stableU64 = (...parts: readonly string[]): bigint => {
  const value = stableU128(...parts) & ((1n << 64n) - 1n)
  return value === 0n ? 1n : value
}
