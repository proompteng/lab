import { createHash, hash } from 'node:crypto'
import { types } from 'node:util'

import { Effect, Result } from 'effect'

import { yieldToEventLoop } from './event-loop-yield'
import { isFrozenEvidence } from './immutable-evidence'
import {
  hasOnlyInternalNonEnumerableDataSymbols,
  isInternalBrandDescriptor,
  isInternalBrandSymbol,
} from './internal-brand'

export const sha256 = (value: string | Uint8Array): string => hash('sha256', value, 'hex')

// Pure memoization caches keyed by already-frozen object references (never carry hidden domain state).
const frozenCanonicalHashes = new WeakMap<object, string>()
const frozenCanonicalBytes = new WeakMap<object, Buffer>()
const verifiedFrozenCanonical = new WeakSet<object>()

const hasEnumerableOwnProperty = (value: object, key: PropertyKey): boolean =>
  Object.prototype.propertyIsEnumerable.call(value, key)
const INITIAL_CHUNK_SIZE = 1_024
const CANONICAL_CHUNK_SIZE = 65_536
const LARGE_BYTES_DIRECT_THRESHOLD = 32_768
const FROZEN_ARRAY_CACHE_MIN_LENGTH = 16
const FROZEN_ARRAY_CACHE_MIN_BYTES = 1024
const KEY_SHAPE_CACHE_SIZE = 8
const ASYNC_ARRAY_YIELD_CHUNK = 256
const ASYNC_SHA256_CHUNK_CHARS = 262_144
const ASYNC_SHA256_CHUNK_BYTES = 524_288

const BYTE_NULL = Buffer.from('null', 'ascii')
const BYTE_TRUE = Buffer.from('true', 'ascii')
const BYTE_FALSE = Buffer.from('false', 'ascii')
const BYTE_OPEN_BRACE = 123
const BYTE_CLOSE_BRACE = 125
const BYTE_OPEN_BRACKET = 91
const BYTE_CLOSE_BRACKET = 93
const BYTE_COMMA = 44
const BYTE_QUOTE = 34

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

interface QuotedKeyEntry {
  readonly key: string
  readonly quotedBytes: Buffer
}

interface KeyShapeEntry {
  readonly rawKeys: readonly string[]
  readonly entries: readonly QuotedKeyEntry[]
}

interface CanonicalWriter {
  writeByte: (byte: number) => void
  writeAscii: (text: string) => void
  writeBytes: (bytes: Uint8Array) => void
  writeQuotedString: (value: string, path: CanonicalJsonPath) => void
}

interface CanonicalContext {
  readonly ancestors: Set<object>
  readonly path: CanonicalJsonPath
  readonly quotedKeys: Map<string, Buffer>
  readonly shapeCache: KeyShapeEntry[]
  shapeNext: number
}

const makeCanonicalContext = (): CanonicalContext => ({
  ancestors: new Set(),
  path: [],
  quotedKeys: new Map(),
  shapeCache: [],
  shapeNext: 0,
})

const makeUtf8StreamingWriter = (
  onChunk: (chunk: Uint8Array) => void,
): {
  readonly writer: CanonicalWriter
  readonly flush: () => void
} => {
  let capacity = INITIAL_CHUNK_SIZE
  let buf = Buffer.allocUnsafe(capacity)
  let offset = 0

  const flush = (): void => {
    if (offset > 0) {
      const slice = buf.subarray(0, offset)
      offset = 0
      onChunk(slice)
    }
  }

  const growOrFlush = (needed: number): void => {
    flush()
    if (capacity < CANONICAL_CHUNK_SIZE) {
      capacity = Math.min(CANONICAL_CHUNK_SIZE, Math.max(capacity * 4, needed))
      buf = Buffer.allocUnsafe(capacity)
    }
  }

  const writeBytes = (bytes: Uint8Array): void => {
    const len = bytes.byteLength
    if (len === 0) return
    if (len >= LARGE_BYTES_DIRECT_THRESHOLD) {
      flush()
      onChunk(bytes)
      return
    }
    if (offset + len > buf.length) {
      growOrFlush(len)
    }
    buf.set(bytes, offset)
    offset += len
  }

  const writeByte = (byte: number): void => {
    if (offset >= buf.length) growOrFlush(1)
    buf[offset++] = byte
  }

  const writeAscii = (text: string): void => {
    const len = text.length
    if (len === 0) return
    if (offset + len > buf.length) {
      growOrFlush(len)
      if (len > buf.length) {
        onChunk(Buffer.from(text, 'ascii'))
        return
      }
    }
    for (let i = 0; i < len; i++) {
      buf[offset++] = text.charCodeAt(i)
    }
  }

  const writeQuotedString = (value: string, path: CanonicalJsonPath): void => {
    const len = value.length
    const needed = len + 2
    if (needed <= CANONICAL_CHUNK_SIZE) {
      if (offset + needed > buf.length) growOrFlush(needed)
      const start = offset
      buf[offset++] = BYTE_QUOTE
      for (let i = 0; i < len; i++) {
        const code = value.charCodeAt(i)
        if (code < 32 || code >= 128 || code === 34 || code === 92) {
          offset = start
          if (!value.isWellFormed()) validationFailure(path, 'invalid-unicode-surrogate', 'string')
          writeBytes(Buffer.from(quoteCanonicalString(value), 'utf8'))
          return
        }
        buf[offset++] = code
      }
      buf[offset++] = BYTE_QUOTE
      return
    }
    if (!value.isWellFormed()) validationFailure(path, 'invalid-unicode-surrogate', 'string')
    writeBytes(Buffer.from(quoteCanonicalString(value), 'utf8'))
  }

  return {
    writer: { writeByte, writeAscii, writeBytes, writeQuotedString },
    flush,
  }
}

const makeUtf8BufferBuilder = (): {
  readonly writer: CanonicalWriter
  readonly finish: () => Buffer
} => {
  const chunks: Buffer[] = []
  let capacity = INITIAL_CHUNK_SIZE
  let buf = Buffer.allocUnsafe(capacity)
  let offset = 0

  const flushChunk = (needed = 0): void => {
    if (offset > 0) {
      chunks.push(buf.subarray(0, offset))
      offset = 0
    }
    if (capacity < CANONICAL_CHUNK_SIZE) {
      capacity = Math.min(CANONICAL_CHUNK_SIZE, Math.max(capacity * 4, needed))
    }
    buf = Buffer.allocUnsafe(capacity)
  }

  const writeBytes = (bytes: Uint8Array): void => {
    const len = bytes.byteLength
    if (len === 0) return
    if (len >= LARGE_BYTES_DIRECT_THRESHOLD) {
      flushChunk(len)
      chunks.push(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
      return
    }
    if (offset + len > buf.length) {
      flushChunk(len)
    }
    buf.set(bytes, offset)
    offset += len
  }

  const writeByte = (byte: number): void => {
    if (offset >= buf.length) flushChunk(1)
    buf[offset++] = byte
  }

  const writeAscii = (text: string): void => {
    const len = text.length
    if (len === 0) return
    if (offset + len > buf.length) {
      flushChunk(len)
      if (len > buf.length) {
        chunks.push(Buffer.from(text, 'ascii'))
        return
      }
    }
    for (let i = 0; i < len; i++) {
      buf[offset++] = text.charCodeAt(i)
    }
  }

  const writeQuotedString = (value: string, path: CanonicalJsonPath): void => {
    const len = value.length
    const needed = len + 2
    if (needed <= CANONICAL_CHUNK_SIZE) {
      if (offset + needed > buf.length) flushChunk(needed)
      const start = offset
      buf[offset++] = BYTE_QUOTE
      for (let i = 0; i < len; i++) {
        const code = value.charCodeAt(i)
        if (code < 32 || code >= 128 || code === 34 || code === 92) {
          offset = start
          if (!value.isWellFormed()) validationFailure(path, 'invalid-unicode-surrogate', 'string')
          writeBytes(Buffer.from(quoteCanonicalString(value), 'utf8'))
          return
        }
        buf[offset++] = code
      }
      buf[offset++] = BYTE_QUOTE
      return
    }
    if (!value.isWellFormed()) validationFailure(path, 'invalid-unicode-surrogate', 'string')
    writeBytes(Buffer.from(quoteCanonicalString(value), 'utf8'))
  }

  const finish = (): Buffer => {
    if (chunks.length === 0) return Buffer.from(buf.subarray(0, offset))
    if (offset > 0) chunks.push(buf.subarray(0, offset))
    return Buffer.concat(chunks)
  }

  return {
    writer: { writeByte, writeAscii, writeBytes, writeQuotedString },
    finish,
  }
}

const findKeyShape = (cache: readonly KeyShapeEntry[], rawKeys: readonly string[]): KeyShapeEntry | undefined => {
  const len = rawKeys.length
  for (let i = 0; i < cache.length; i++) {
    const candidate = cache[i]
    if (candidate === undefined || candidate.rawKeys.length !== len) continue
    let match = true
    for (let j = 0; j < len; j++) {
      if (candidate.rawKeys[j] !== rawKeys[j]) {
        match = false
        break
      }
    }
    if (match) return candidate
  }
  return undefined
}

const recordKeyShape = (
  context: CanonicalContext,
  rawKeys: readonly string[],
  entries: readonly QuotedKeyEntry[],
): void => {
  const shape: KeyShapeEntry = { rawKeys, entries }
  if (context.shapeCache.length < KEY_SHAPE_CACHE_SIZE) {
    context.shapeCache.push(shape)
  } else {
    context.shapeCache[context.shapeNext] = shape
    context.shapeNext = (context.shapeNext + 1) & (KEY_SHAPE_CACHE_SIZE - 1)
  }
}

const encodeQuotedKey = (context: CanonicalContext, key: string): Buffer => {
  let quoted = context.quotedKeys.get(key)
  if (quoted === undefined) {
    if (!key.isWellFormed()) validationFailure(context.path, 'invalid-unicode-key', 'string')
    quoted = Buffer.from(`${quoteCanonicalString(key)}:`, 'utf8')
    context.quotedKeys.set(key, quoted)
  }
  return quoted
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
  const stringKeys: string[] = []
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]
    if (typeof key === 'string') {
      stringKeys.push(key)
    } else if (typeof key === 'symbol' && isInternalBrandSymbol(key)) {
      const valid = inspect(path, 'object', 'property-descriptor', () => isInternalBrandDescriptor(value, key))
      if (!valid) return validationFailure(path, 'symbol-key', 'object')
    } else {
      return validationFailure(path, 'symbol-key', 'object')
    }
  }
  return stringKeys.sort()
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

const serializeProxyArray = (value: readonly unknown[], context: CanonicalContext, writer: CanonicalWriter): void => {
  const { ancestors, path } = context
  if (ancestors.has(value)) validationFailure(path, 'cycle', 'array')

  const enumerableKeys = canonicalArrayKeys(value, path)

  ancestors.add(value)
  writer.writeByte(BYTE_OPEN_BRACKET)
  for (let index = 0; index < enumerableKeys.length; index++) {
    const key = enumerableKeys[index]
    if (key === undefined) continue
    if (index > 0) writer.writeByte(BYTE_COMMA)
    path.push(Number(key))
    try {
      serializeCanonicalValue(dataProperty(value, key, path, 'array'), context, writer)
    } finally {
      path.pop()
    }
  }
  writer.writeByte(BYTE_CLOSE_BRACKET)
  ancestors.delete(value)
}

const serializeVerifiedFrozenArray = (
  value: readonly unknown[],
  context: CanonicalContext,
  writer: CanonicalWriter,
): void => {
  if (value.length >= FROZEN_ARRAY_CACHE_MIN_LENGTH) {
    const cached = frozenCanonicalBytes.get(value)
    if (cached !== undefined) {
      writer.writeBytes(cached)
      return
    }
    const builder = makeUtf8BufferBuilder()
    builder.writer.writeByte(BYTE_OPEN_BRACKET)
    for (let index = 0; index < value.length; index++) {
      if (index > 0) builder.writer.writeByte(BYTE_COMMA)
      serializeCanonicalValue(value[index], context, builder.writer)
    }
    builder.writer.writeByte(BYTE_CLOSE_BRACKET)
    const captured = builder.finish()
    if (captured.byteLength >= FROZEN_ARRAY_CACHE_MIN_BYTES) {
      frozenCanonicalBytes.set(value, captured)
    }
    writer.writeBytes(captured)
    return
  }
  writer.writeByte(BYTE_OPEN_BRACKET)
  for (let index = 0; index < value.length; index++) {
    if (index > 0) writer.writeByte(BYTE_COMMA)
    serializeCanonicalValue(value[index], context, writer)
  }
  writer.writeByte(BYTE_CLOSE_BRACKET)
}

const serializeVerifiedFrozenObject = (value: object, context: CanonicalContext, writer: CanonicalWriter): void => {
  const cached = frozenCanonicalBytes.get(value)
  if (cached !== undefined) {
    writer.writeBytes(cached)
    return
  }
  const keys = Object.keys(value)
  const record = value as Record<string, unknown>
  const shape = findKeyShape(context.shapeCache, keys)
  writer.writeByte(BYTE_OPEN_BRACE)
  if (shape !== undefined) {
    const entries = shape.entries
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!
      if (index > 0) writer.writeByte(BYTE_COMMA)
      writer.writeBytes(entry.quotedBytes)
      serializeCanonicalValue(record[entry.key], context, writer)
    }
    writer.writeByte(BYTE_CLOSE_BRACE)
    return
  }
  const cacheable = keys.length > 0 && keys.length <= 64
  const rawKeys = cacheable ? keys.slice() : undefined
  if (keys.length > 1 && !isSortedStrings(keys)) keys.sort()
  const entries: QuotedKeyEntry[] | undefined = cacheable ? [] : undefined
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]
    if (key === undefined) continue
    if (index > 0) writer.writeByte(BYTE_COMMA)
    const quotedBytes = encodeQuotedKey(context, key)
    if (entries !== undefined) entries.push({ key, quotedBytes })
    writer.writeBytes(quotedBytes)
    serializeCanonicalValue(record[key], context, writer)
  }
  writer.writeByte(BYTE_CLOSE_BRACE)
  if (rawKeys !== undefined && entries !== undefined) {
    recordKeyShape(context, rawKeys, entries)
  }
}

const serializeFrozenEvidenceArray = (
  value: readonly unknown[],
  context: CanonicalContext,
  writer: CanonicalWriter,
): void => {
  const { ancestors, path } = context
  if (ancestors.has(value)) validationFailure(path, 'cycle', 'array')
  if (value.length >= FROZEN_ARRAY_CACHE_MIN_LENGTH) {
    const cached = frozenCanonicalBytes.get(value)
    if (cached !== undefined) {
      writer.writeBytes(cached)
      return
    }
  }
  const length = assertDenseNonProxyArray(value, path)
  ancestors.add(value)
  if (length >= FROZEN_ARRAY_CACHE_MIN_LENGTH) {
    const builder = makeUtf8BufferBuilder()
    builder.writer.writeByte(BYTE_OPEN_BRACKET)
    for (let index = 0; index < length; index++) {
      if (index > 0) builder.writer.writeByte(BYTE_COMMA)
      path.push(index)
      serializeCanonicalValue(value[index], context, builder.writer)
      path.pop()
    }
    builder.writer.writeByte(BYTE_CLOSE_BRACKET)
    ancestors.delete(value)
    verifiedFrozenCanonical.add(value)
    const captured = builder.finish()
    if (captured.byteLength >= FROZEN_ARRAY_CACHE_MIN_BYTES) {
      frozenCanonicalBytes.set(value, captured)
    }
    writer.writeBytes(captured)
    return
  }
  writer.writeByte(BYTE_OPEN_BRACKET)
  for (let index = 0; index < length; index++) {
    if (index > 0) writer.writeByte(BYTE_COMMA)
    path.push(index)
    serializeCanonicalValue(value[index], context, writer)
    path.pop()
  }
  writer.writeByte(BYTE_CLOSE_BRACKET)
  ancestors.delete(value)
  verifiedFrozenCanonical.add(value)
}

const serializeFrozenEvidenceObject = (value: object, context: CanonicalContext, writer: CanonicalWriter): void => {
  const { ancestors, path } = context
  if (ancestors.has(value)) validationFailure(path, 'cycle', 'object')
  const cached = frozenCanonicalBytes.get(value)
  if (cached !== undefined) {
    writer.writeBytes(cached)
    return
  }
  const prototype: unknown = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return validationFailure(path, 'non-plain-object', 'object')
  if (!hasOnlyInternalNonEnumerableDataSymbols(value)) return validationFailure(path, 'symbol-key', 'object')
  const keys = Object.keys(value)
  if (Object.getOwnPropertyNames(value).length !== keys.length) {
    // Non-enumerable own property exists; delegate to full descriptor serializer for exact error path.
    serializeNonProxyObject(value, context, writer)
    return
  }
  const record = value as Record<string, unknown>
  const shape = findKeyShape(context.shapeCache, keys)
  ancestors.add(value)
  writer.writeByte(BYTE_OPEN_BRACE)
  if (shape !== undefined) {
    const entries = shape.entries
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!
      if (index > 0) writer.writeByte(BYTE_COMMA)
      path.push(entry.key)
      writer.writeBytes(entry.quotedBytes)
      serializeCanonicalValue(record[entry.key], context, writer)
      path.pop()
    }
    writer.writeByte(BYTE_CLOSE_BRACE)
    ancestors.delete(value)
    verifiedFrozenCanonical.add(value)
    return
  }
  const cacheable = keys.length > 0 && keys.length <= 64
  const rawKeys = cacheable ? keys.slice() : undefined
  if (keys.length > 1 && !isSortedStrings(keys)) keys.sort()
  const entries: QuotedKeyEntry[] | undefined = cacheable ? [] : undefined
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]
    if (key === undefined) continue
    const quotedBytes = encodeQuotedKey(context, key)
    if (entries !== undefined) entries.push({ key, quotedBytes })
    if (index > 0) writer.writeByte(BYTE_COMMA)
    path.push(key)
    writer.writeBytes(quotedBytes)
    serializeCanonicalValue(record[key], context, writer)
    path.pop()
  }
  writer.writeByte(BYTE_CLOSE_BRACE)
  ancestors.delete(value)
  verifiedFrozenCanonical.add(value)
  if (rawKeys !== undefined && entries !== undefined) {
    recordKeyShape(context, rawKeys, entries)
  }
}

const serializeNonProxyArray = (
  value: readonly unknown[],
  context: CanonicalContext,
  writer: CanonicalWriter,
): void => {
  const { ancestors, path } = context
  if (ancestors.has(value)) validationFailure(path, 'cycle', 'array')

  const length = assertDenseNonProxyArray(value, path)

  ancestors.add(value)
  writer.writeByte(BYTE_OPEN_BRACKET)
  for (let index = 0; index < length; index++) {
    if (index > 0) writer.writeByte(BYTE_COMMA)
    path.push(index)
    const descriptor = Object.getOwnPropertyDescriptor(value, index)
    if (descriptor === undefined || descriptor.enumerable !== true || !('value' in descriptor)) {
      return validationFailure(path, 'non-data-property', 'array-property')
    }
    serializeCanonicalValue(descriptor.value, context, writer)
    path.pop()
  }
  writer.writeByte(BYTE_CLOSE_BRACKET)
  ancestors.delete(value)
  if (isFrozenEvidence(value)) verifiedFrozenCanonical.add(value)
}

const serializeProxyObject = (value: object, context: CanonicalContext, writer: CanonicalWriter): void => {
  const { ancestors, path } = context
  if (ancestors.has(value)) validationFailure(path, 'cycle', 'object')

  const keys = canonicalObjectKeys(value, path)

  ancestors.add(value)
  writer.writeByte(BYTE_OPEN_BRACE)
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]
    if (key === undefined) continue
    if (!key.isWellFormed()) validationFailure(path, 'invalid-unicode-key', 'string')
    if (index > 0) writer.writeByte(BYTE_COMMA)
    path.push(key)
    try {
      const item = dataProperty(value, key, path, 'object')
      const quotedBytes = encodeQuotedKey(context, key)
      writer.writeBytes(quotedBytes)
      serializeCanonicalValue(item, context, writer)
    } finally {
      path.pop()
    }
  }
  writer.writeByte(BYTE_CLOSE_BRACE)
  ancestors.delete(value)
}

const serializeNonProxyObject = (value: object, context: CanonicalContext, writer: CanonicalWriter): void => {
  const { ancestors, path } = context
  if (ancestors.has(value)) validationFailure(path, 'cycle', 'object')

  const prototype: unknown = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return validationFailure(path, 'non-plain-object', 'object')
  if (!hasOnlyInternalNonEnumerableDataSymbols(value)) return validationFailure(path, 'symbol-key', 'object')
  const keys = Object.getOwnPropertyNames(value)
  const shape = findKeyShape(context.shapeCache, keys)
  ancestors.add(value)
  writer.writeByte(BYTE_OPEN_BRACE)
  if (shape !== undefined) {
    const entries = shape.entries
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!
      if (index > 0) writer.writeByte(BYTE_COMMA)
      path.push(entry.key)
      const descriptor = Object.getOwnPropertyDescriptor(value, entry.key)
      if (descriptor === undefined || descriptor.enumerable !== true || !('value' in descriptor)) {
        return validationFailure(path, 'non-data-property', 'object-property')
      }
      writer.writeBytes(entry.quotedBytes)
      serializeCanonicalValue(descriptor.value, context, writer)
      path.pop()
    }
    writer.writeByte(BYTE_CLOSE_BRACE)
    ancestors.delete(value)
    if (isFrozenEvidence(value)) verifiedFrozenCanonical.add(value)
    return
  }
  const cacheable = keys.length > 0 && keys.length <= 64
  const rawKeys = cacheable ? keys.slice() : undefined
  if (keys.length > 1 && !isSortedStrings(keys)) keys.sort()
  const entries: QuotedKeyEntry[] | undefined = cacheable ? [] : undefined
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]
    if (key === undefined) continue
    const quotedBytes = encodeQuotedKey(context, key)
    if (entries !== undefined) entries.push({ key, quotedBytes })
    if (index > 0) writer.writeByte(BYTE_COMMA)
    path.push(key)
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (descriptor === undefined || descriptor.enumerable !== true || !('value' in descriptor)) {
      return validationFailure(path, 'non-data-property', 'object-property')
    }
    writer.writeBytes(quotedBytes)
    serializeCanonicalValue(descriptor.value, context, writer)
    path.pop()
  }
  writer.writeByte(BYTE_CLOSE_BRACE)
  ancestors.delete(value)
  if (isFrozenEvidence(value)) verifiedFrozenCanonical.add(value)
  if (rawKeys !== undefined && entries !== undefined) {
    recordKeyShape(context, rawKeys, entries)
  }
}

const serializeCanonicalValue = (value: unknown, context: CanonicalContext, writer: CanonicalWriter): void => {
  if (value === null) {
    writer.writeBytes(BYTE_NULL)
    return
  }
  if (typeof value === 'string') {
    writer.writeQuotedString(value, context.path)
    return
  }
  if (typeof value === 'boolean') {
    writer.writeBytes(value ? BYTE_TRUE : BYTE_FALSE)
    return
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) validationFailure(context.path, 'non-finite-number', 'number')
    writer.writeAscii(String(value))
    return
  }
  if (typeof value !== 'object') return validationFailure(context.path, 'non-json-type', typeof value)

  if (verifiedFrozenCanonical.has(value)) {
    if (Array.isArray(value)) {
      serializeVerifiedFrozenArray(value, context, writer)
    } else {
      serializeVerifiedFrozenObject(value, context, writer)
    }
    return
  }
  if (isFrozenEvidence(value)) {
    if (Array.isArray(value)) {
      serializeFrozenEvidenceArray(value, context, writer)
    } else {
      serializeFrozenEvidenceObject(value, context, writer)
    }
    return
  }
  if (types.isProxy(value)) {
    if (inspect(context.path, 'object', 'array-classification', () => Array.isArray(value))) {
      serializeProxyArray(value as readonly unknown[], context, writer)
    } else {
      serializeProxyObject(value, context, writer)
    }
    return
  }
  if (Array.isArray(value)) {
    serializeNonProxyArray(value, context, writer)
  } else {
    serializeNonProxyObject(value, context, writer)
  }
}

export const canonicalJsonV1Result = (value: unknown): Result.Result<string, CanonicalJsonFailure> => {
  try {
    const builder = makeUtf8BufferBuilder()
    // Reuse only immutable key encodings and key shapes within this call; every property and value is still inspected.
    serializeCanonicalValue(value, makeCanonicalContext(), builder.writer)
    return Result.succeed(builder.finish().toString('utf8'))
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
  if (left === right && verifiedFrozenCanonical.has(left)) return true
  if (left !== right) {
    const leftBytes = frozenCanonicalBytes.get(left)
    if (leftBytes !== undefined) {
      const rightBytes = frozenCanonicalBytes.get(right)
      if (rightBytes !== undefined) return Buffer.compare(leftBytes, rightBytes) === 0
    }
  }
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
  const leftFrozen = isFrozenEvidence(left)
  const rightFrozen = isFrozenEvidence(right)
  if (leftFrozen) verifiedFrozenCanonical.add(left)
  if (rightFrozen) verifiedFrozenCanonical.add(right)
  if (leftFrozen && rightFrozen) {
    const leftBytes = frozenCanonicalBytes.get(left)
    const rightBytes = frozenCanonicalBytes.get(right)
    if (leftBytes !== undefined && rightBytes === undefined) {
      frozenCanonicalBytes.set(right, leftBytes)
    } else if (rightBytes !== undefined && leftBytes === undefined) {
      frozenCanonicalBytes.set(left, rightBytes)
    }
    const leftHash = frozenCanonicalHashes.get(left)
    const rightHash = frozenCanonicalHashes.get(right)
    if (leftHash !== undefined && rightHash === undefined) {
      frozenCanonicalHashes.set(right, leftHash)
    } else if (rightHash !== undefined && leftHash === undefined) {
      frozenCanonicalHashes.set(left, rightHash)
    }
  }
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

export const canonicalUtf8BytesV1Result = (value: unknown): Result.Result<Uint8Array, CanonicalHashFailure> => {
  const immutable = typeof value === 'object' && value !== null && isFrozenEvidence(value)
  if (immutable) {
    const cached = frozenCanonicalBytes.get(value)
    if (cached !== undefined) return Result.succeed(new Uint8Array(cached))
  }
  try {
    const builder = makeUtf8BufferBuilder()
    serializeCanonicalValue(value, makeCanonicalContext(), builder.writer)
    const buffer = builder.finish()
    if (immutable) {
      frozenCanonicalBytes.set(value, buffer)
      verifiedFrozenCanonical.add(value)
      return Result.succeed(new Uint8Array(buffer))
    }
    return Result.succeed(buffer)
  } catch (cause) {
    if (cause instanceof CanonicalJsonError || cause instanceof CanonicalHashError) return Result.fail(cause.failure)
    throw cause
  }
}

export const warmFrozenCanonicalHashV1Result = (value: unknown): Result.Result<string, CanonicalHashFailure> => {
  if (typeof value === 'object' && value !== null && isFrozenEvidence(value)) {
    const cachedHash = frozenCanonicalHashes.get(value)
    if (cachedHash !== undefined && frozenCanonicalBytes.has(value)) return Result.succeed(cachedHash)
    let buffer = frozenCanonicalBytes.get(value)
    if (buffer === undefined) {
      try {
        const builder = makeUtf8BufferBuilder()
        serializeCanonicalValue(value, makeCanonicalContext(), builder.writer)
        buffer = builder.finish()
        frozenCanonicalBytes.set(value, buffer)
        verifiedFrozenCanonical.add(value)
      } catch (cause) {
        if (cause instanceof CanonicalJsonError || cause instanceof CanonicalHashError)
          return Result.fail(cause.failure)
        throw cause
      }
    }
    if (cachedHash !== undefined) return Result.succeed(cachedHash)
    try {
      const digest = hashStep(() => sha256(buffer))
      frozenCanonicalHashes.set(value, digest)
      return Result.succeed(digest)
    } catch (cause) {
      if (cause instanceof CanonicalJsonError || cause instanceof CanonicalHashError) return Result.fail(cause.failure)
      throw cause
    }
  }
  return canonicalHashV1Result(value)
}

export const attachVerifiedFrozenCanonicalBytes = (value: object, bytes: Uint8Array, digest?: string): boolean => {
  if (types.isProxy(value) || !isFrozenEvidence(value)) return false
  const buffer = Buffer.from(bytes)
  if (digest !== undefined && sha256(buffer) !== digest) return false
  frozenCanonicalBytes.set(value, buffer)
  verifiedFrozenCanonical.add(value)
  if (digest !== undefined) frozenCanonicalHashes.set(value, digest)
  return true
}

export const canonicalHashV1Result = (value: unknown): Result.Result<string, CanonicalHashFailure> => {
  const immutable = typeof value === 'object' && value !== null && isFrozenEvidence(value)
  if (immutable) {
    const cached = frozenCanonicalHashes.get(value)
    if (cached !== undefined) return Result.succeed(cached)
    const cachedBytes = frozenCanonicalBytes.get(value)
    if (cachedBytes !== undefined) {
      try {
        const digest = hashStep(() => sha256(cachedBytes))
        frozenCanonicalHashes.set(value, digest)
        return Result.succeed(digest)
      } catch (cause) {
        if (cause instanceof CanonicalJsonError || cause instanceof CanonicalHashError)
          return Result.fail(cause.failure)
        throw cause
      }
    }
  }
  try {
    const hasher = hashStep(() => createHash('sha256'))
    const stream = makeUtf8StreamingWriter((chunk) => {
      hashStep(() => hasher.update(chunk))
    })
    serializeCanonicalValue(value, makeCanonicalContext(), stream.writer)
    stream.flush()
    const digest = hashStep(() => hasher.digest('hex'))
    if (immutable) {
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
    const builder = makeUtf8BufferBuilder()
    serializeCanonicalValue(value, makeCanonicalContext(), builder.writer)
    const buffer = builder.finish()
    hashStep(() => hasher.update(buffer))
    const body = buffer.toString('utf8')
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

const catchCanonicalFailure = <A>(evaluate: () => A): Effect.Effect<A, CanonicalHashFailure> =>
  Effect.suspend(() => {
    try {
      return Effect.succeed(evaluate())
    } catch (cause) {
      if (cause instanceof CanonicalJsonError || cause instanceof CanonicalHashError) return Effect.fail(cause.failure)
      return Effect.die(cause)
    }
  })

const serializeCanonicalValueEffect = (
  value: unknown,
  context: CanonicalContext,
  writer: CanonicalWriter,
): Effect.Effect<void, CanonicalHashFailure> =>
  Effect.suspend(() => {
    if (typeof value !== 'object' || value === null || types.isProxy(value)) {
      return catchCanonicalFailure(() => serializeCanonicalValue(value, context, writer))
    }
    if (verifiedFrozenCanonical.has(value)) {
      if (Array.isArray(value)) {
        if (value.length < ASYNC_ARRAY_YIELD_CHUNK || frozenCanonicalBytes.has(value)) {
          return catchCanonicalFailure(() => serializeVerifiedFrozenArray(value, context, writer))
        }
        return serializeVerifiedFrozenArrayEffect(value, context, writer)
      }
      if (frozenCanonicalBytes.has(value)) {
        return catchCanonicalFailure(() => serializeVerifiedFrozenObject(value, context, writer))
      }
      return serializeVerifiedFrozenObjectEffect(value, context, writer)
    }
    if (isFrozenEvidence(value)) {
      if (Array.isArray(value)) {
        if (value.length < ASYNC_ARRAY_YIELD_CHUNK || frozenCanonicalBytes.has(value)) {
          return catchCanonicalFailure(() => serializeFrozenEvidenceArray(value, context, writer))
        }
        return serializeFrozenEvidenceArrayEffect(value, context, writer)
      }
      if (frozenCanonicalBytes.has(value)) {
        return catchCanonicalFailure(() => serializeFrozenEvidenceObject(value, context, writer))
      }
      return serializeFrozenEvidenceObjectEffect(value, context, writer)
    }
    if (Array.isArray(value)) {
      if (value.length < ASYNC_ARRAY_YIELD_CHUNK) {
        return catchCanonicalFailure(() => serializeNonProxyArray(value, context, writer))
      }
      return serializeNonProxyArrayEffect(value, context, writer)
    }
    return serializeNonProxyObjectEffect(value, context, writer)
  })

const serializeVerifiedFrozenArrayEffect = (
  value: readonly unknown[],
  context: CanonicalContext,
  writer: CanonicalWriter,
): Effect.Effect<void, CanonicalHashFailure> =>
  Effect.gen(function* () {
    const builder = makeUtf8BufferBuilder()
    builder.writer.writeByte(BYTE_OPEN_BRACKET)
    for (let start = 0; start < value.length; start += ASYNC_ARRAY_YIELD_CHUNK) {
      const end = Math.min(start + ASYNC_ARRAY_YIELD_CHUNK, value.length)
      yield* catchCanonicalFailure(() => {
        for (let index = start; index < end; index++) {
          if (index > 0) builder.writer.writeByte(BYTE_COMMA)
          serializeCanonicalValue(value[index], context, builder.writer)
        }
      })
      if (end < value.length) yield* yieldToEventLoop
    }
    yield* catchCanonicalFailure(() => {
      builder.writer.writeByte(BYTE_CLOSE_BRACKET)
      const captured = builder.finish()
      if (captured.byteLength >= FROZEN_ARRAY_CACHE_MIN_BYTES) {
        frozenCanonicalBytes.set(value, captured)
      }
      writer.writeBytes(captured)
    })
  })

const serializeFrozenEvidenceArrayEffect = (
  value: readonly unknown[],
  context: CanonicalContext,
  writer: CanonicalWriter,
): Effect.Effect<void, CanonicalHashFailure> =>
  Effect.gen(function* () {
    const { ancestors, path } = context
    const length = yield* catchCanonicalFailure(() => {
      if (ancestors.has(value)) validationFailure(path, 'cycle', 'array')
      const resolved = assertDenseNonProxyArray(value, path)
      ancestors.add(value)
      return resolved
    })
    const builder = makeUtf8BufferBuilder()
    builder.writer.writeByte(BYTE_OPEN_BRACKET)
    return yield* Effect.gen(function* () {
      for (let start = 0; start < length; start += ASYNC_ARRAY_YIELD_CHUNK) {
        const end = Math.min(start + ASYNC_ARRAY_YIELD_CHUNK, length)
        yield* catchCanonicalFailure(() => {
          for (let index = start; index < end; index++) {
            if (index > 0) builder.writer.writeByte(BYTE_COMMA)
            path.push(index)
            serializeCanonicalValue(value[index], context, builder.writer)
            path.pop()
          }
        })
        if (end < length) yield* yieldToEventLoop
      }
      yield* catchCanonicalFailure(() => {
        builder.writer.writeByte(BYTE_CLOSE_BRACKET)
        verifiedFrozenCanonical.add(value)
        const captured = builder.finish()
        if (captured.byteLength >= FROZEN_ARRAY_CACHE_MIN_BYTES) {
          frozenCanonicalBytes.set(value, captured)
        }
        writer.writeBytes(captured)
      })
    }).pipe(Effect.ensuring(Effect.sync(() => ancestors.delete(value))))
  })

const serializeNonProxyArrayEffect = (
  value: readonly unknown[],
  context: CanonicalContext,
  writer: CanonicalWriter,
): Effect.Effect<void, CanonicalHashFailure> =>
  Effect.gen(function* () {
    const { ancestors, path } = context
    const length = yield* catchCanonicalFailure(() => {
      if (ancestors.has(value)) validationFailure(path, 'cycle', 'array')
      const resolved = assertDenseNonProxyArray(value, path)
      ancestors.add(value)
      writer.writeByte(BYTE_OPEN_BRACKET)
      return resolved
    })
    return yield* Effect.gen(function* () {
      for (let start = 0; start < length; start += ASYNC_ARRAY_YIELD_CHUNK) {
        const end = Math.min(start + ASYNC_ARRAY_YIELD_CHUNK, length)
        yield* catchCanonicalFailure(() => {
          for (let index = start; index < end; index++) {
            if (index > 0) writer.writeByte(BYTE_COMMA)
            path.push(index)
            const descriptor = Object.getOwnPropertyDescriptor(value, index)
            if (descriptor === undefined || descriptor.enumerable !== true || !('value' in descriptor)) {
              return validationFailure(path, 'non-data-property', 'array-property')
            }
            serializeCanonicalValue(descriptor.value, context, writer)
            path.pop()
          }
        })
        if (end < length) yield* yieldToEventLoop
      }
      yield* catchCanonicalFailure(() => {
        writer.writeByte(BYTE_CLOSE_BRACKET)
        if (isFrozenEvidence(value)) verifiedFrozenCanonical.add(value)
      })
    }).pipe(Effect.ensuring(Effect.sync(() => ancestors.delete(value))))
  })

const serializeVerifiedFrozenObjectEffect = (
  value: object,
  context: CanonicalContext,
  writer: CanonicalWriter,
): Effect.Effect<void, CanonicalHashFailure> =>
  Effect.gen(function* () {
    const record = value as Record<string, unknown>
    const entries = yield* catchCanonicalFailure(() => {
      const keys = Object.keys(value)
      const shape = findKeyShape(context.shapeCache, keys)
      writer.writeByte(BYTE_OPEN_BRACE)
      if (shape !== undefined) return shape.entries
      const cacheable = keys.length > 0 && keys.length <= 64
      const rawKeys = cacheable ? keys.slice() : undefined
      if (keys.length > 1 && !isSortedStrings(keys)) keys.sort()
      const built: QuotedKeyEntry[] = []
      for (let index = 0; index < keys.length; index++) {
        const key = keys[index]
        if (key === undefined) continue
        built.push({ key, quotedBytes: encodeQuotedKey(context, key) })
      }
      if (rawKeys !== undefined) recordKeyShape(context, rawKeys, built)
      return built
    })
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!
      const prop = record[entry.key]
      if (typeof prop === 'object' && prop !== null) {
        yield* catchCanonicalFailure(() => {
          if (index > 0) writer.writeByte(BYTE_COMMA)
          writer.writeBytes(entry.quotedBytes)
        })
        yield* serializeCanonicalValueEffect(prop, context, writer)
      } else {
        yield* catchCanonicalFailure(() => {
          if (index > 0) writer.writeByte(BYTE_COMMA)
          writer.writeBytes(entry.quotedBytes)
          serializeCanonicalValue(prop, context, writer)
        })
      }
    }
    yield* catchCanonicalFailure(() => {
      writer.writeByte(BYTE_CLOSE_BRACE)
    })
  })

const serializeFrozenEvidenceObjectEffect = (
  value: object,
  context: CanonicalContext,
  writer: CanonicalWriter,
): Effect.Effect<void, CanonicalHashFailure> =>
  Effect.gen(function* () {
    const { ancestors, path } = context
    const prep = yield* catchCanonicalFailure(() => {
      if (ancestors.has(value)) validationFailure(path, 'cycle', 'object')
      const prototype: unknown = Object.getPrototypeOf(value)
      if (prototype !== Object.prototype && prototype !== null)
        return validationFailure(path, 'non-plain-object', 'object')
      if (!hasOnlyInternalNonEnumerableDataSymbols(value)) return validationFailure(path, 'symbol-key', 'object')
      const keys = Object.keys(value)
      if (Object.getOwnPropertyNames(value).length !== keys.length) {
        serializeNonProxyObject(value, context, writer)
        return undefined
      }
      const shape = findKeyShape(context.shapeCache, keys)
      ancestors.add(value)
      writer.writeByte(BYTE_OPEN_BRACE)
      if (shape !== undefined) return shape.entries
      const cacheable = keys.length > 0 && keys.length <= 64
      const rawKeys = cacheable ? keys.slice() : undefined
      if (keys.length > 1 && !isSortedStrings(keys)) keys.sort()
      const built: QuotedKeyEntry[] = []
      for (let index = 0; index < keys.length; index++) {
        const key = keys[index]
        if (key === undefined) continue
        built.push({ key, quotedBytes: encodeQuotedKey(context, key) })
      }
      if (rawKeys !== undefined) recordKeyShape(context, rawKeys, built)
      return built
    })
    if (prep === undefined) return
    const record = value as Record<string, unknown>
    return yield* Effect.gen(function* () {
      for (let index = 0; index < prep.length; index++) {
        const entry = prep[index]!
        const prop = record[entry.key]
        if (typeof prop === 'object' && prop !== null) {
          yield* catchCanonicalFailure(() => {
            if (index > 0) writer.writeByte(BYTE_COMMA)
            path.push(entry.key)
            writer.writeBytes(entry.quotedBytes)
          })
          yield* serializeCanonicalValueEffect(prop, context, writer).pipe(
            Effect.ensuring(Effect.sync(() => path.pop())),
          )
        } else {
          yield* catchCanonicalFailure(() => {
            if (index > 0) writer.writeByte(BYTE_COMMA)
            path.push(entry.key)
            writer.writeBytes(entry.quotedBytes)
            serializeCanonicalValue(prop, context, writer)
            path.pop()
          })
        }
      }
      yield* catchCanonicalFailure(() => {
        writer.writeByte(BYTE_CLOSE_BRACE)
        verifiedFrozenCanonical.add(value)
      })
    }).pipe(Effect.ensuring(Effect.sync(() => ancestors.delete(value))))
  })

const serializeNonProxyObjectEffect = (
  value: object,
  context: CanonicalContext,
  writer: CanonicalWriter,
): Effect.Effect<void, CanonicalHashFailure> =>
  Effect.gen(function* () {
    const { ancestors, path } = context
    const entries = yield* catchCanonicalFailure(() => {
      if (ancestors.has(value)) validationFailure(path, 'cycle', 'object')
      const prototype: unknown = Object.getPrototypeOf(value)
      if (prototype !== Object.prototype && prototype !== null)
        return validationFailure(path, 'non-plain-object', 'object')
      if (!hasOnlyInternalNonEnumerableDataSymbols(value)) return validationFailure(path, 'symbol-key', 'object')
      const keys = Object.getOwnPropertyNames(value)
      const shape = findKeyShape(context.shapeCache, keys)
      ancestors.add(value)
      writer.writeByte(BYTE_OPEN_BRACE)
      if (shape !== undefined) return shape.entries
      const cacheable = keys.length > 0 && keys.length <= 64
      const rawKeys = cacheable ? keys.slice() : undefined
      if (keys.length > 1 && !isSortedStrings(keys)) keys.sort()
      const built: QuotedKeyEntry[] = []
      for (let index = 0; index < keys.length; index++) {
        const key = keys[index]
        if (key === undefined) continue
        built.push({ key, quotedBytes: encodeQuotedKey(context, key) })
      }
      if (rawKeys !== undefined) recordKeyShape(context, rawKeys, built)
      return built
    })
    return yield* Effect.gen(function* () {
      for (let index = 0; index < entries.length; index++) {
        const entry = entries[index]!
        const prop = yield* catchCanonicalFailure(() => {
          if (index > 0) writer.writeByte(BYTE_COMMA)
          path.push(entry.key)
          const descriptor = Object.getOwnPropertyDescriptor(value, entry.key)
          if (descriptor === undefined || descriptor.enumerable !== true || !('value' in descriptor)) {
            return validationFailure(path, 'non-data-property', 'object-property')
          }
          writer.writeBytes(entry.quotedBytes)
          return descriptor.value
        })
        if (typeof prop === 'object' && prop !== null) {
          yield* serializeCanonicalValueEffect(prop, context, writer).pipe(
            Effect.ensuring(Effect.sync(() => path.pop())),
          )
        } else {
          yield* catchCanonicalFailure(() => {
            serializeCanonicalValue(prop, context, writer)
          }).pipe(Effect.ensuring(Effect.sync(() => path.pop())))
        }
      }
      yield* catchCanonicalFailure(() => {
        writer.writeByte(BYTE_CLOSE_BRACE)
        if (isFrozenEvidence(value)) verifiedFrozenCanonical.add(value)
      })
    }).pipe(Effect.ensuring(Effect.sync(() => ancestors.delete(value))))
  })

export const sha256Effect = (value: string): Effect.Effect<string> =>
  Effect.gen(function* () {
    if (value.length < ASYNC_SHA256_CHUNK_CHARS) return sha256(value)
    const hasher = createHash('sha256')
    let offset = 0
    while (offset < value.length) {
      let end = Math.min(offset + ASYNC_SHA256_CHUNK_CHARS, value.length)
      // Never split a UTF-16 surrogate pair across chunk boundaries.
      if (end < value.length) {
        const lastCode = value.charCodeAt(end - 1)
        if (lastCode >= 0xd800 && lastCode <= 0xdbff) end++
      }
      hasher.update(value.slice(offset, end), 'utf8')
      offset = end
      if (offset < value.length) yield* yieldToEventLoop
    }
    return hasher.digest('hex')
  })

export const canonicalHashV1Effect = (value: unknown): Effect.Effect<string, CanonicalHashFailure> =>
  Effect.gen(function* () {
    const immutable = typeof value === 'object' && value !== null && isFrozenEvidence(value)
    if (immutable) {
      const cached = frozenCanonicalHashes.get(value)
      if (cached !== undefined) return cached
      const cachedBytes = frozenCanonicalBytes.get(value)
      if (cachedBytes !== undefined) {
        const digest = yield* catchCanonicalFailure(() => hashStep(() => sha256(cachedBytes)))
        frozenCanonicalHashes.set(value, digest)
        return digest
      }
    }
    const hasher = yield* catchCanonicalFailure(() => hashStep(() => createHash('sha256')))
    const stream = makeUtf8StreamingWriter((chunk) => {
      hashStep(() => hasher.update(chunk))
    })
    yield* serializeCanonicalValueEffect(value, makeCanonicalContext(), stream.writer)
    const digest = yield* catchCanonicalFailure(() => {
      stream.flush()
      return hashStep(() => hasher.digest('hex'))
    })
    if (immutable) frozenCanonicalHashes.set(value, digest)
    return digest
  })

export const canonicalJsonWithHashV1Effect = (
  value: unknown,
): Effect.Effect<{ readonly body: string; readonly hash: string; readonly byteLength: number }, CanonicalHashFailure> =>
  Effect.gen(function* () {
    const builder = makeUtf8BufferBuilder()
    yield* serializeCanonicalValueEffect(value, makeCanonicalContext(), builder.writer)
    const buffer = yield* catchCanonicalFailure(() => builder.finish())
    const hasher = yield* catchCanonicalFailure(() => hashStep(() => createHash('sha256')))
    if (buffer.byteLength < ASYNC_SHA256_CHUNK_BYTES) {
      yield* catchCanonicalFailure(() => hashStep(() => hasher.update(buffer)))
    } else {
      for (let offset = 0; offset < buffer.byteLength; offset += ASYNC_SHA256_CHUNK_BYTES) {
        const end = Math.min(offset + ASYNC_SHA256_CHUNK_BYTES, buffer.byteLength)
        yield* catchCanonicalFailure(() => hashStep(() => hasher.update(buffer.subarray(offset, end))))
        if (end < buffer.byteLength) yield* yieldToEventLoop
      }
    }
    const digest = yield* catchCanonicalFailure(() => hashStep(() => hasher.digest('hex')))
    const body = buffer.toString('utf8')
    if (typeof value === 'object' && value !== null && isFrozenEvidence(value)) {
      frozenCanonicalHashes.set(value, digest)
    }
    return { body, hash: digest, byteLength: buffer.byteLength }
  })

export const canonicalCollectionHashesV1Result = <T extends object>(
  records: readonly T[],
): Result.Result<
  { readonly collectionHash: string; readonly itemHashes: ReadonlyMap<T, string> },
  CanonicalHashFailure
> => {
  try {
    const context = makeCanonicalContext()
    const collectionHasher = hashStep(() => createHash('sha256'))
    const itemHashes = new Map<T, string>()
    const open = Buffer.from([BYTE_OPEN_BRACKET])
    const comma = Buffer.from([BYTE_COMMA])
    const close = Buffer.from([BYTE_CLOSE_BRACKET])
    hashStep(() => collectionHasher.update(open))
    for (let index = 0; index < records.length; index++) {
      const record = records[index]!
      if (index > 0) hashStep(() => collectionHasher.update(comma))
      const evidenceFrozen = isFrozenEvidence(record)
      const cachedBytes = evidenceFrozen ? frozenCanonicalBytes.get(record) : undefined
      const cachedHash = evidenceFrozen ? frozenCanonicalHashes.get(record) : undefined
      if (cachedBytes !== undefined && cachedHash !== undefined) {
        hashStep(() => collectionHasher.update(cachedBytes))
        itemHashes.set(record, cachedHash)
        continue
      }
      const builder = makeUtf8BufferBuilder()
      context.ancestors.clear()
      context.path.length = 0
      try {
        serializeCanonicalValue(record, context, builder.writer)
      } catch (cause) {
        if (cause instanceof CanonicalJsonError && cause.failure.reason !== 'sha256-failed') {
          throw new CanonicalJsonError({
            ...cause.failure,
            path: `$[${index}]${cause.failure.path.slice(1)}`,
          })
        }
        throw cause
      }
      const bytes = builder.finish()
      const digest = hashStep(() => sha256(bytes))
      hashStep(() => collectionHasher.update(bytes))
      itemHashes.set(record, digest)
      if (evidenceFrozen) {
        if (bytes.byteLength >= FROZEN_ARRAY_CACHE_MIN_BYTES) {
          frozenCanonicalBytes.set(record, bytes)
        }
        frozenCanonicalHashes.set(record, digest)
      }
    }
    hashStep(() => collectionHasher.update(close))
    return Result.succeed({ collectionHash: hashStep(() => collectionHasher.digest('hex')), itemHashes })
  } catch (cause) {
    if (cause instanceof CanonicalJsonError || cause instanceof CanonicalHashError) return Result.fail(cause.failure)
    throw cause
  }
}

const frozenCanonicalStrings = new WeakMap<object, string>()

/**
 * Serialize a JSON value while splicing cached UTF-8 canonical encodings for frozen subtrees.
 * Output is valid JSON with exact UTF-8 byte length; falls back to JSON.stringify on uncached/non-plain values.
 */
export const serializeJsonWithCachedFrozenSubtrees = (
  value: unknown,
): { readonly json: string; readonly bytes: number } => {
  if (typeof value !== 'object' || value === null || types.isProxy(value)) {
    const json = JSON.stringify(value)
    return { json, bytes: Buffer.byteLength(json, 'utf8') }
  }
  let hasSpliced = false
  const parts: string[] = []
  let bytes = 0
  const appendLiteral = (text: string): void => {
    parts.push(text)
    bytes += Buffer.byteLength(text, 'utf8')
  }
  const appendCached = (obj: object, cached: Buffer): void => {
    let text = frozenCanonicalStrings.get(obj)
    if (text === undefined) {
      text = cached.toString('utf8')
      frozenCanonicalStrings.set(obj, text)
    }
    parts.push(text)
    bytes += cached.byteLength
    hasSpliced = true
  }
  const visit = (node: unknown, ancestors: Set<object>): boolean => {
    if (node === null || typeof node !== 'object') {
      const encoded = JSON.stringify(node)
      if (encoded === undefined) return false
      appendLiteral(encoded)
      return true
    }
    if (types.isProxy(node)) return false
    if (isFrozenEvidence(node)) {
      const cached = frozenCanonicalBytes.get(node)
      if (cached !== undefined) {
        appendCached(node, cached)
        return true
      }
    }
    if (ancestors.has(node)) return false
    if (Array.isArray(node)) {
      ancestors.add(node)
      parts.push('[')
      bytes += 1
      for (let index = 0; index < node.length; index++) {
        if (index > 0) {
          parts.push(',')
          bytes += 1
        }
        const element = node[index]
        if (element === undefined || typeof element === 'function' || typeof element === 'symbol') {
          parts.push('null')
          bytes += 4
        } else if (!visit(element, ancestors)) {
          ancestors.delete(node)
          return false
        }
      }
      parts.push(']')
      bytes += 1
      ancestors.delete(node)
      return true
    }
    const proto: unknown = Object.getPrototypeOf(node)
    if (proto !== Object.prototype && proto !== null) {
      const encoded = JSON.stringify(node)
      if (encoded === undefined) return false
      appendLiteral(encoded)
      return true
    }
    if (typeof (node as { toJSON?: unknown }).toJSON === 'function') return false
    const keys = Object.keys(node)
    const record = node as Record<string, unknown>
    ancestors.add(node)
    parts.push('{')
    bytes += 1
    let emitted = 0
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index]!
      const prop = record[key]
      if (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol') continue
      if (emitted > 0) {
        parts.push(',')
        bytes += 1
      }
      emitted++
      const quoted = quoteCanonicalString(key)
      appendLiteral(quoted)
      parts.push(':')
      bytes += 1
      if (!visit(prop, ancestors)) {
        ancestors.delete(node)
        return false
      }
    }
    parts.push('}')
    bytes += 1
    ancestors.delete(node)
    return true
  }
  const ok = visit(value, new Set())
  if (!ok || !hasSpliced) {
    const json = JSON.stringify(value)
    return { json, bytes: Buffer.byteLength(json, 'utf8') }
  }
  return { json: parts.join(''), bytes }
}

export const stableU128 = (...parts: readonly string[]): bigint => {
  const value = BigInt(`0x${sha256(parts.join('\u001f')).slice(0, 32)}`)
  return value === 0n ? 1n : value
}

export const stableU64 = (...parts: readonly string[]): bigint => {
  const value = stableU128(...parts) & ((1n << 64n) - 1n)
  return value === 0n ? 1n : value
}
