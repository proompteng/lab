import { readFileSync, statSync } from 'node:fs'
import { basename, dirname } from 'node:path'

import { Effect } from 'effect'

import { DEFAULT_WORKSPACE_SEARCH_EXCLUDES, READ_SCOPES, readOnlyAnnotations } from '../constants'
import { agentsShellErrorFromUnknown } from '../errors'
import { asPositiveInteger } from '../limits'
import { toolSecurityMeta, type EffectTool } from '../mcp-adapter'
import { jsonTextResult } from '../results'
import {
  CommandResultSchema,
  ReadFileInputSchema,
  ReadFileOutputSchema,
  SearchInputSchema,
  type ReadFileInput,
  type SearchInput,
} from '../schemas'
import { resolveWorkspacePath } from '../workspace-policy'

const utf8CharLengthAt = (buffer: Buffer, index: number): number => {
  const lead = buffer[index]
  if (lead === undefined) return 1
  let expected = 1
  if (lead >= 0xc2 && lead <= 0xdf) expected = 2
  else if (lead >= 0xe0 && lead <= 0xef) expected = 3
  else if (lead >= 0xf0 && lead <= 0xf4) expected = 4
  else return 1
  if (index + expected > buffer.length) return 1
  for (let i = 1; i < expected; i += 1) {
    const cont = buffer[index + i]
    if (cont === undefined || (cont & 0xc0) !== 0x80) return 1
  }
  return expected
}

export const utf8SafeSliceEnd = (buffer: Buffer, start: number, maxBytes: number): number => {
  const hardEnd = Math.min(buffer.length, start + maxBytes)
  if (hardEnd >= buffer.length) return hardEnd
  let end = hardEnd
  let backedUp = 0
  // Walk back across UTF-8 continuation bytes (10xxxxxx) so multi-byte characters are not split across pages.
  while (end > start && backedUp < 3) {
    const byte = buffer[end]
    if (byte === undefined || (byte & 0xc0) !== 0x80) break
    end -= 1
    backedUp += 1
  }
  if (end < hardEnd) {
    const charLen = utf8CharLengthAt(buffer, end)
    if (charLen > 1 && end + charLen > hardEnd) {
      if (end > start) return end
      throw new Error(
        `maxBytes (${maxBytes}) is too small to fit the ${charLen}-byte UTF-8 character at byteOffset ${start}`,
      )
    }
  }
  return hardEnd
}

export type LineRangeSlice =
  | { readonly found: false; readonly totalLines: number }
  | {
      readonly found: true
      readonly rangeStartByte: number
      readonly sliceEnd: number
      readonly actualEndLine: number
      readonly truncated: boolean
      readonly totalLines: number
    }

export const sliceLineRange = (
  buffer: Buffer,
  requestedStartLine: number,
  requestedEndLine: number | undefined,
  maxBytes: number,
): LineRangeSlice => {
  let totalLines = 0
  let lineStart = 0
  let rangeStartByte = -1
  let sliceEnd = -1
  let actualEndLine = 0
  let truncated = false
  let rangeComplete = false

  while (lineStart < buffer.length) {
    const nl = buffer.indexOf(0x0a, lineStart)
    const lineEnd = nl === -1 ? buffer.length : nl + 1
    totalLines += 1

    if (
      !rangeComplete &&
      totalLines >= requestedStartLine &&
      (requestedEndLine === undefined || totalLines <= requestedEndLine)
    ) {
      if (rangeStartByte === -1) {
        rangeStartByte = lineStart
      }
      if (lineEnd - rangeStartByte <= maxBytes) {
        sliceEnd = lineEnd
        actualEndLine = totalLines
      } else if (actualEndLine === 0) {
        // Single requested line exceeds maxBytes: return a UTF-8 safe prefix so byteOffset can continue it.
        sliceEnd = utf8SafeSliceEnd(buffer, rangeStartByte, maxBytes)
        actualEndLine = totalLines
        truncated = true
        rangeComplete = true
      } else {
        truncated = true
        rangeComplete = true
      }
    }

    lineStart = lineEnd
  }

  if (rangeStartByte === -1) {
    return { found: false, totalLines }
  }
  return {
    found: true,
    rangeStartByte,
    sliceEnd,
    actualEndLine,
    truncated,
    totalLines,
  }
}

export const createFileTools = (): EffectTool[] => [
  {
    name: 'search',
    title: 'Search files',
    description:
      'Search text under /workspace with rg. Bounded output, default dependency/cache excludes, and optional globs.',
    inputSchema: SearchInputSchema,
    outputSchema: CommandResultSchema,
    annotations: readOnlyAnnotations,
    scopes: READ_SCOPES,
    ...toolSecurityMeta([READ_SCOPES[0]]),
    handler: (args: SearchInput, { config, runner, auth }) =>
      Effect.tryPromise({
        try: async () => {
          const rgArgs = ['--line-number', '--no-heading', '--color=never', '--hidden']
          for (const exclude of DEFAULT_WORKSPACE_SEARCH_EXCLUDES) {
            rgArgs.push('-g', `!${exclude}/**`)
          }
          if (args.globs) {
            for (const glob of args.globs) {
              if (glob.includes('\0')) {
                throw new Error('globs entries must not contain NUL bytes')
              }
              rgArgs.push('-g', glob)
            }
          }
          if (args.fixedStrings) rgArgs.push('--fixed-strings')
          if (args.caseSensitive === false) rgArgs.push('--ignore-case')
          const target = resolveWorkspacePath(runner.resolveRoot(args.sessionId, auth), args.path)
          const directory = statSync(target).isDirectory()
          rgArgs.push('--', args.query, directory ? '.' : basename(target))
          const result = await runner.runProcess({
            command: 'rg',
            args: rgArgs,
            cwd: directory ? target : dirname(target),
            sessionId: args.sessionId,
            timeoutSeconds: config.defaultTimeoutSeconds,
            maxOutputBytes: args.maxOutputBytes,
            okExitCodes: [0, 1],
            auth,
            auditEvent: 'search',
          })
          return jsonTextResult(result)
        },
        catch: agentsShellErrorFromUnknown,
      }),
  },
  {
    name: 'read_file',
    title: 'Read file',
    description:
      'Read a bounded UTF-8 file slice under /workspace with optional 1-based startLine/endLine or 0-based byteOffset.',
    inputSchema: ReadFileInputSchema,
    outputSchema: ReadFileOutputSchema,
    annotations: readOnlyAnnotations,
    scopes: READ_SCOPES,
    ...toolSecurityMeta([READ_SCOPES[0]]),
    handler: (args: ReadFileInput, { config, runner, auth }) =>
      Effect.try({
        try: () => {
          const isLineMode = args.startLine !== undefined || args.endLine !== undefined
          if (isLineMode && args.byteOffset !== undefined) {
            throw new Error('byteOffset cannot be combined with startLine or endLine')
          }
          const requestedStartLine = args.startLine ?? 1
          if (args.endLine !== undefined && args.endLine < requestedStartLine) {
            throw new Error('endLine must be greater than or equal to startLine')
          }

          const path = args.sessionId
            ? resolveWorkspacePath(runner.resolveRoot(args.sessionId, auth), args.path)
            : resolveWorkspacePath(config.workspaceRoot, args.path)
          const maxBytes = asPositiveInteger(
            args.maxBytes,
            'maxBytes',
            config.defaultOutputBytes,
            config.maxOutputBytes,
            1,
          )
          const buffer = readFileSync(path)

          if (isLineMode) {
            const slice = sliceLineRange(buffer, requestedStartLine, args.endLine, maxBytes)
            if (!slice.found) {
              return jsonTextResult({
                path,
                content: '',
                bytes: buffer.length,
                truncated: false,
                totalLines: slice.totalLines,
              })
            }

            return jsonTextResult({
              path,
              content: buffer.subarray(slice.rangeStartByte, slice.sliceEnd).toString('utf8'),
              bytes: buffer.length,
              truncated: slice.truncated,
              byteOffset: slice.rangeStartByte,
              ...(slice.truncated ? { nextByteOffset: slice.sliceEnd } : {}),
              startLine: requestedStartLine,
              endLine: slice.actualEndLine,
              totalLines: slice.totalLines,
            })
          }

          const offset = args.byteOffset ?? 0
          if (offset >= buffer.length) {
            return jsonTextResult({
              path,
              content: '',
              bytes: buffer.length,
              truncated: false,
              byteOffset: offset,
            })
          }
          const sliceEnd = utf8SafeSliceEnd(buffer, offset, maxBytes)
          const truncated = sliceEnd < buffer.length
          return jsonTextResult({
            path,
            content: buffer.subarray(offset, sliceEnd).toString('utf8'),
            bytes: buffer.length,
            truncated,
            byteOffset: offset,
            ...(truncated ? { nextByteOffset: sliceEnd } : {}),
          })
        },
        catch: agentsShellErrorFromUnknown,
      }),
  },
]
