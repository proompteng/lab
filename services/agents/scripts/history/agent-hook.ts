import { z } from 'zod'
import { isSensitiveMemoryText } from '../../src/memory-mcp/disclosure'

const command = z
  .string()
  .min(1)
  .max(100_000)
  .refine((text) => !isSensitiveMemoryText(text))
const session = z.string().min(1)
const directory = z.string().optional()
const status = z.int().min(0).max(255)
const antigravity = z.object({
  hookEventName: z.literal('PostToolUse'),
  conversationId: session,
  cwd: directory,
  error: z.string().nullish(),
  toolCall: z.object({
    name: z.literal('run_command'),
    args: z.object({ CommandLine: command, Cwd: directory }),
  }),
})
const cursor = z.object({
  hook_event_name: z.enum(['postToolUse', 'postToolUseFailure']),
  conversation_id: session,
  cwd: directory,
  tool_name: z.literal('Shell'),
  tool_input: z.object({ command }),
  tool_output: z.string().optional(),
  failure_type: z.string().optional(),
  duration: z.number().min(0).max(86_400_000).optional(),
})
const gemini = z.object({
  hook_event_name: z.literal('AfterTool'),
  session_id: session,
  cwd: directory,
  tool_name: z.literal('run_shell_command'),
  tool_input: z.object({ command, dir_path: directory }),
  tool_response: z.object({ error: z.unknown().optional(), exitCode: status.optional() }),
})

function cursorExit(output?: string) {
  if (!output) return
  try {
    return status.safeParse(JSON.parse(output)?.exitCode).data
  } catch {
    return
  }
}

export function shellEvent(input: unknown) {
  const event = z.union([antigravity, cursor, gemini]).safeParse(input).data
  if (!event) return
  if ('toolCall' in event) {
    const reported = /^exit status (\d{1,3})$/.exec(event.error ?? '')
    return {
      author: 'antigravity',
      session: event.conversationId,
      cwd: event.toolCall.args.Cwd || event.cwd,
      command: event.toolCall.args.CommandLine,
      exit: reported ? status.safeParse(Number(reported[1])).data : undefined,
      failed: Boolean(event.error),
    }
  }
  if (event.hook_event_name === 'AfterTool') {
    return {
      author: 'gemini',
      session: event.session_id,
      cwd: event.tool_input.dir_path?.startsWith('/') ? event.tool_input.dir_path : event.cwd,
      command: event.tool_input.command,
      exit: event.tool_response.exitCode,
      failed: Boolean(event.tool_response.error),
    }
  }
  if (event.failure_type === 'permission_denied') return
  return {
    author: 'cursor',
    session: event.conversation_id,
    cwd: event.cwd,
    command: event.tool_input.command,
    duration: event.duration,
    exit: cursorExit(event.tool_output),
    failed: event.hook_event_name === 'postToolUseFailure',
  }
}
