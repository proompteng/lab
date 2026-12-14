import { expect, it } from 'vitest'
import { shellEvent } from './agent-hook'

it('records Cursor shell results without the prompt, output or denied commands', () => {
  const input = {
    conversation_id: 'one',
    hook_event_name: 'postToolUse',
    cwd: '/workspace',
    tool_name: 'Shell',
    tool_input: { command: 'npm test' },
    tool_output: JSON.stringify({ exitCode: 3, stdout: 'private output' }),
    duration: 1432,
  }
  expect(shellEvent(input)).toEqual({
    author: 'cursor',
    command: 'npm test',
    cwd: '/workspace',
    duration: 1432,
    exit: 3,
    failed: false,
    session: 'one',
  })
  const failure = { ...input, hook_event_name: 'postToolUseFailure', tool_output: undefined }
  expect(shellEvent(failure)).toMatchObject({ failed: true, exit: undefined })
  expect(shellEvent({ ...failure, failure_type: 'permission_denied' })).toBeUndefined()
  expect(shellEvent({ ...input, tool_name: 'Read' })).toBeUndefined()
})

it('keeps Gemini tool status separate from exit codes and ignores sensitive commands', () => {
  const input = {
    session_id: 'two',
    hook_event_name: 'AfterTool',
    tool_name: 'run_shell_command',
    cwd: '/workspace',
    tool_input: { command: 'bun test' },
    tool_response: { llmContent: 'private', returnDisplay: 'private' },
  }
  expect(shellEvent(input)).toEqual({
    author: 'gemini',
    session: 'two',
    cwd: '/workspace',
    command: 'bun test',
    failed: false,
    exit: undefined,
  })
  expect(shellEvent({ ...input, tool_response: { error: { message: 'failed' } } })).toMatchObject({ failed: true })
  expect(shellEvent({ ...input, tool_input: { command: 'export PASSWORD=sample' } })).toBeUndefined()
})

it('reads only command fields and explicit process exit codes from Antigravity', () => {
  const input = {
    conversationId: 'three',
    hookEventName: 'PostToolUse',
    lastUserInput: 'private',
    cwd: '/workspace',
    toolCall: { name: 'run_command', args: { CommandLine: 'git diff --check' } },
  }
  expect(shellEvent({ ...input, error: 'exit status 42' })).toEqual({
    author: 'antigravity',
    session: 'three',
    cwd: '/workspace',
    command: 'git diff --check',
    failed: true,
    exit: 42,
  })
  expect(shellEvent(input)).toMatchObject({ failed: false, exit: undefined })
  expect(shellEvent({ ...input, hookEventName: 'PreToolUse' })).toBeUndefined()
})
