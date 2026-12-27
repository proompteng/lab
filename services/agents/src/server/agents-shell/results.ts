import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { ToolAuditContext } from './audit'
import type { AuditSinkStatus } from './audit-writer'
import { AGENTS_SHELL_VERSION } from './constants'

export const toolResultMeta = (
  trace: ToolAuditContext | undefined,
  catalog: { version: string; sha256: string },
  audit: AuditSinkStatus & { flushed: boolean; rejectedCallFrames: number },
) => ({
  'agents-shell/trace': trace,
  'agents-shell/catalog': catalog,
  'agents-shell/audit': audit,
})

// The adapter flushes the audit sink after paging. Reserve its widest counters and both UUIDs.
const maxCounter = Number.MAX_SAFE_INTEGER
const jobMeta = toolResultMeta(
  { requestId: '0'.repeat(36), toolCallId: '0'.repeat(36), tool: 'status' },
  { version: AGENTS_SHELL_VERSION, sha256: '0'.repeat(64) },
  {
    rejectedCallFrames: maxCounter,
    pendingBytes: maxCounter,
    pendingFrames: maxCounter,
    rejectedFrames: maxCounter,
    failedWrites: maxCounter,
    stalled: false,
    flushed: false,
  },
)
export const JOB_REPLY_META_BYTES = Buffer.byteLength(',"_meta":') + Buffer.byteLength(JSON.stringify(jobMeta))

export const jsonTextResult = (structuredContent: Record<string, unknown>): CallToolResult => ({
  structuredContent,
  content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
})

export const errorResult = (message: string, challenge?: string): CallToolResult => ({
  isError: true,
  content: [{ type: 'text', text: message }],
  ...(challenge ? { _meta: { 'mcp/www_authenticate': [challenge] } } : {}),
})
