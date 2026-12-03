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

const utf8SafeSliceEnd = (buffer: Buffer, start: number, maxBytes: number): number => {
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
  const lead = buffer[end]
  if (end > start && end < hardEnd && lead !== undefined && (lead & 0xc0) === 0xc0) {
    return end
  }
  return hardEnd
}

const computeLineRanges = (buffer: Buffer): Array<readonly [start: number, end: number]> => {
  const ranges: Array<readonly [start: number, end: number]> = []
  let lineStart = 0
  for (let i = 0; i < buffer.length; i += 1) {
    if (buffer[i] === 0x0a) {
      ranges.push([lineStart, i + 1])
      lineStart = i + 1
    }
  }
  if (lineStart < buffer.length) {
    ranges.push([lineStart, buffer.length])
  }
  return ranges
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
            const lineRanges = computeLineRanges(buffer)
            const totalLines = lineRanges.length
            if (totalLines === 0 || requestedStartLine > totalLines) {
              return jsonTextResult({
                path,
                content: '',
                bytes: buffer.length,
                truncated: false,
                totalLines,
              })
            }
            const startIdx = requestedStartLine - 1
            const targetEndIdx = Math.min(totalLines, args.endLine ?? totalLines) - 1
            const firstRange = lineRanges[startIdx]
            if (!firstRange) {
              return jsonTextResult({
                path,
                content: '',
                bytes: buffer.length,
                truncated: false,
                totalLines,
              })
            }
            const rangeStartByte = firstRange[0]
            let lastFittingIdx = startIdx - 1
            for (let idx = startIdx; idx <= targetEndIdx; idx += 1) {
              const range = lineRanges[idx]
              if (!range || range[1] - rangeStartByte > maxBytes) break
              lastFittingIdx = idx
            }

            let sliceEnd: number
            let actualEndLine: number
            let truncated: boolean
            if (lastFittingIdx >= startIdx) {
              const endRange = lineRanges[lastFittingIdx]
              sliceEnd = endRange ? endRange[1] : rangeStartByte
              actualEndLine = lastFittingIdx + 1
              truncated = lastFittingIdx < targetEndIdx
            } else {
              // Single requested line exceeds maxBytes: return a UTF-8 safe prefix so byteOffset can continue it.
              sliceEnd = utf8SafeSliceEnd(buffer, rangeStartByte, maxBytes)
              actualEndLine = requestedStartLine
              truncated = true
            }

            return jsonTextResult({
              path,
              content: buffer.subarray(rangeStartByte, sliceEnd).toString('utf8'),
              bytes: buffer.length,
              truncated,
              byteOffset: rangeStartByte,
              ...(truncated ? { nextByteOffset: sliceEnd } : {}),
              startLine: requestedStartLine,
              endLine: actualEndLine,
              totalLines,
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
