import { randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'

import { normalizeCliArgs, readOnlyGitArgs } from '../agents-shell/cli-policy'
import {
  DEFAULT_OUTPUT_BYTES,
  DEFAULT_TIMEOUT_SECONDS,
  DEFAULT_WORKSPACE_SEARCH_EXCLUDES,
  MAX_OUTPUT_BYTES,
  MAX_TIMEOUT_SECONDS,
} from '../agents-shell/constants'
import { appendTail, outputFromOffset, previewCommand, tail } from '../agents-shell/jobs'
import { asPositiveInteger } from '../agents-shell/limits'
import { formatCommand } from '../agents-shell/process-runner'
import { sliceLineRange, utf8SafeSliceEnd } from '../agents-shell/tools/file'
import { validateCodexPatch } from '../agents-shell/tools/patch'
import { isInsidePath, resolveExistingDirectory, resolveWorkspacePath } from '../agents-shell/workspace-policy'
import {
  AgentRunOperationError,
  sha256Hex,
  type ExecutionFence,
  type ShellExecutionReceiptRef,
  type WorkspaceApplyPatchInput,
  type WorkspaceExecInput,
  type WorkspaceGitArgsInput,
  type WorkspaceReadFileInput,
  type WorkspaceSearchInput,
} from './contracts'

const SAFE_CHILD_ENV_KEYS = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'TERM'] as const

export type ResolvedRunWorkspace = {
  rootPath: string
  workspaceUid: string
}

export type WorkspaceRootResolver = (fence: ExecutionFence) => Promise<ResolvedRunWorkspace> | ResolvedRunWorkspace

export type WorkspaceProcessSpawnOptions = {
  command: string
  args: string[]
  cwd: string
  env: Record<string, string>
  stdin?: string
}

export type WorkspaceProcessHooks = {
  spawn?: typeof spawn
  killProcessGroup?: (child: ChildProcess, signal: NodeJS.Signals) => boolean
  isProcessGroupAlive?: (pid: number) => boolean
}

export type WorkspaceExecutorOptions = {
  resolveWorkspaceRoot: WorkspaceRootResolver
  defaultTimeoutSeconds?: number
  maxTimeoutSeconds?: number
  defaultOutputBytes?: number
  maxOutputBytes?: number
  cancelGraceMs?: number
  killGraceMs?: number
  pipeDrainGraceMs?: number
  shellBinary?: string
  gitBinary?: string
  rgBinary?: string
  applyPatchBinary?: string
  hooks?: WorkspaceProcessHooks
}

export type WorkspaceExecOutcome =
  | {
      kind: 'completed'
      result: {
        ok: boolean
        cwd: string
        exitCode: number
        signal: null
        stdout: string
        stderr: string
        stdoutBytes: number
        stderrBytes: number
        stdoutTruncated: boolean
        stderrTruncated: boolean
        commandHash: string
        commandPreview: string
      }
      shellReceipt: ShellExecutionReceiptRef
    }
  | {
      kind: 'cancelled'
      shellReceipt: ShellExecutionReceiptRef
    }
  | {
      kind: 'indeterminate'
      reason: string
      shellReceipt: ShellExecutionReceiptRef
    }

export type WorkspaceExecutor = {
  readFile: (fence: ExecutionFence, input: WorkspaceReadFileInput) => Promise<Record<string, unknown>>
  search: (fence: ExecutionFence, input: WorkspaceSearchInput, signal?: AbortSignal) => Promise<Record<string, unknown>>
  gitRead: (
    fence: ExecutionFence,
    input: WorkspaceGitArgsInput,
    signal?: AbortSignal,
  ) => Promise<Record<string, unknown>>
  gitWrite: (fence: ExecutionFence, input: WorkspaceGitArgsInput, signal?: AbortSignal) => Promise<WorkspaceExecOutcome>
  applyPatch: (
    fence: ExecutionFence,
    input: WorkspaceApplyPatchInput,
    signal?: AbortSignal,
  ) => Promise<WorkspaceExecOutcome & { changedFiles?: string[] }>
  exec: (fence: ExecutionFence, input: WorkspaceExecInput, signal?: AbortSignal) => Promise<WorkspaceExecOutcome>
}

export const createIsolatedWorkspaceRootResolver = (baseRoot: string): WorkspaceRootResolver => {
  const canonicalBase = resolve(baseRoot)
  return (fence) => {
    const candidate = resolve(canonicalBase, fence.namespace, fence.agentRunUid, fence.workspaceUid)
    if (!isInsidePath(canonicalBase, candidate)) {
      throw new AgentRunOperationError(403, 'workspace_fenced', 'Resolved workspace path escapes workspace base')
    }
    return { rootPath: candidate, workspaceUid: fence.workspaceUid }
  }
}

const buildIsolatedChildEnv = (workspaceRoot: string): Record<string, string> => {
  const env: Record<string, string> = {
    HOME: workspaceRoot,
    AGENTS_DURABLE_WORKSPACE: workspaceRoot,
    GIT_TERMINAL_PROMPT: '0',
    TERM: 'dumb',
  }
  for (const key of SAFE_CHILD_ENV_KEYS) {
    const value = process.env[key]
    if (value) env[key] = value
  }
  return env
}

const nearestExistingPath = (candidate: string): string => {
  let cursor = candidate
  while (!existsSync(cursor)) {
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return cursor
}

export const resolveContainedWorkspacePath = (workspaceRoot: string, inputPath?: string | null): string => {
  const root = resolve(workspaceRoot)
  if (!existsSync(root)) {
    throw new AgentRunOperationError(409, 'workspace_fenced', 'Isolated run workspace root does not exist')
  }
  const realRoot = realpathSync(root)
  let candidate: string
  try {
    candidate = resolveWorkspacePath(root, inputPath)
  } catch (error) {
    throw new AgentRunOperationError(
      403,
      'workspace_error',
      error instanceof Error ? error.message : 'Path escapes run workspace',
      undefined,
      { cause: error },
    )
  }
  const existingTarget = nearestExistingPath(candidate)
  const realTarget = realpathSync(existingTarget)
  if (!isInsidePath(realRoot, realTarget)) {
    throw new AgentRunOperationError(403, 'workspace_error', 'Workspace path escapes root through a symlink')
  }
  return candidate
}

const resolveContainedDirectory = (workspaceRoot: string, cwd?: string | null): string => {
  const candidate = resolveContainedWorkspacePath(workspaceRoot, cwd)
  try {
    return resolveExistingDirectory(workspaceRoot, candidate)
  } catch (error) {
    throw new AgentRunOperationError(
      400,
      'workspace_error',
      error instanceof Error ? error.message : 'Workspace cwd does not exist',
      undefined,
      { cause: error },
    )
  }
}

const defaultKillProcessGroup = (child: ChildProcess, signal: NodeJS.Signals): boolean => {
  const pid = child.pid
  if (!pid) return false
  try {
    process.kill(-pid, signal)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ESRCH') return true
    try {
      return child.kill(signal)
    } catch {
      return false
    }
  }
}

const defaultIsProcessGroupAlive = (pid: number): boolean => {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ESRCH') return false
    if (code === 'EPERM') return true
    return false
  }
}

export const createWorkspaceExecutor = (options: WorkspaceExecutorOptions): WorkspaceExecutor => {
  const defaultTimeoutSeconds = options.defaultTimeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS
  const maxTimeoutSeconds = options.maxTimeoutSeconds ?? MAX_TIMEOUT_SECONDS
  const defaultOutputBytes = options.defaultOutputBytes ?? DEFAULT_OUTPUT_BYTES
  const maxOutputBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES
  const cancelGraceMs = options.cancelGraceMs ?? 500
  const killGraceMs = options.killGraceMs ?? 500
  const pipeDrainGraceMs = options.pipeDrainGraceMs ?? 250
  const shellBinary = options.shellBinary ?? '/bin/bash'
  const gitBinary = options.gitBinary ?? 'git'
  const rgBinary = options.rgBinary ?? 'rg'
  const applyPatchBinary = options.applyPatchBinary ?? 'apply_patch'
  const spawnImpl = options.hooks?.spawn ?? spawn
  const killGroup = options.hooks?.killProcessGroup ?? defaultKillProcessGroup
  const isGroupAlive = options.hooks?.isProcessGroupAlive ?? defaultIsProcessGroupAlive

  const resolveRunRoot = async (fence: ExecutionFence) => {
    const resolved = await options.resolveWorkspaceRoot(fence)
    if (resolved.workspaceUid !== fence.workspaceUid) {
      throw new AgentRunOperationError(409, 'workspace_fenced', 'Resolved workspace UID does not match AgentRun fence')
    }
    return resolve(resolved.rootPath)
  }

  const runControlledProcess = async (params: {
    workspaceRoot: string
    command: string
    args: string[]
    displayCommand: string
    cwd: string
    stdin?: string
    timeoutSeconds?: number
    maxOutputBytes?: number
    okExitCodes?: number[]
    signal?: AbortSignal
  }): Promise<WorkspaceExecOutcome> => {
    const executionId = randomUUID()
    const commandHash = sha256Hex(params.displayCommand)
    const commandPreview = previewCommand(params.displayCommand)
    const cwdRelative = relative(params.workspaceRoot, params.cwd) || '.'
    const timeoutSeconds = asPositiveInteger(
      params.timeoutSeconds,
      'timeoutSeconds',
      defaultTimeoutSeconds,
      maxTimeoutSeconds,
    )
    const outputLimit = asPositiveInteger(
      params.maxOutputBytes,
      'maxOutputBytes',
      defaultOutputBytes,
      maxOutputBytes,
      1024,
    )

    if (params.signal?.aborted) {
      return {
        kind: 'cancelled',
        shellReceipt: {
          executionId,
          commandHash,
          cwdRelative,
          state: 'cancelled',
          exitCode: null,
          signal: null,
          processesStopped: true,
          captureIncomplete: false,
          indeterminateReason: null,
        },
      }
    }

    const stdout = tail()
    const stderr = tail()
    let timedOut = false
    let cancelled = false
    let captureIncomplete = false
    let spawnError: Error | null = null
    let lastOutputAt = performance.now()
    let exitCode: number | null = null
    let exitSignal: string | null = null

    const child = spawnImpl(params.command, params.args, {
      cwd: params.cwd,
      env: buildIsolatedChildEnv(params.workspaceRoot),
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const waitClosed = (timeoutMs: number): Promise<boolean> => {
      if (child.exitCode !== null || child.signalCode !== null) {
        return Promise.resolve(true)
      }
      return new Promise<boolean>((resolveWait) => {
        let settled = false
        const finish = (closed: boolean) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          child.off('close', onClose)
          child.off('exit', onExit)
          resolveWait(closed)
        }
        const onClose = () => finish(true)
        const onExit = () => finish(true)
        const timer = setTimeout(() => finish(false), timeoutMs)
        child.once('close', onClose)
        child.once('exit', onExit)
      })
    }

    const waitGroupStopped = async (pid: number, timeoutMs: number): Promise<boolean> => {
      const deadline = performance.now() + timeoutMs
      for (;;) {
        if (!isGroupAlive(pid)) return true
        const remaining = deadline - performance.now()
        if (remaining <= 0) return !isGroupAlive(pid)
        await new Promise((resolveWait) => setTimeout(resolveWait, Math.min(15, remaining)))
      }
    }

    const terminateGroup = async (): Promise<boolean> => {
      const pid = child.pid
      if (!pid) return true
      killGroup(child, 'SIGTERM')
      await Promise.all([waitClosed(cancelGraceMs), waitGroupStopped(pid, cancelGraceMs)])
      if (!isGroupAlive(pid)) return true
      killGroup(child, 'SIGKILL')
      await Promise.all([waitClosed(killGraceMs), waitGroupStopped(pid, killGraceMs)])
      return !isGroupAlive(pid)
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      lastOutputAt = performance.now()
      appendTail(stdout, Buffer.from(chunk), outputLimit)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      lastOutputAt = performance.now()
      appendTail(stderr, Buffer.from(chunk), outputLimit)
    })
    child.stdout?.on('error', () => {
      captureIncomplete = true
    })
    child.stderr?.on('error', () => {
      captureIncomplete = true
    })

    if (params.stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => {
        captureIncomplete = true
      })
      child.stdin.write(params.stdin)
    }
    child.stdin?.end()

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined
    let drainHandle: ReturnType<typeof setTimeout> | undefined
    let killEscalationHandle: ReturnType<typeof setTimeout> | undefined

    let abortFinishHandle: ReturnType<typeof setTimeout> | undefined
    const onAbort = () => {
      if (cancelled) return
      cancelled = true
      killGroup(child, 'SIGTERM')
      killEscalationHandle = setTimeout(() => {
        killGroup(child, 'SIGKILL')
        abortFinishHandle = setTimeout(() => {
          child.emit('__agent_run_cancel_timeout')
        }, killGraceMs)
      }, cancelGraceMs)
    }

    params.signal?.addEventListener('abort', onAbort, { once: true })

    await new Promise<void>((resolveDone) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timeoutHandle)
        clearTimeout(drainHandle)
        clearTimeout(killEscalationHandle)
        clearTimeout(abortFinishHandle)
        if (child.stdout && !child.stdout.readableEnded) {
          captureIncomplete = true
          child.stdout.destroy()
        }
        if (child.stderr && !child.stderr.readableEnded) {
          captureIncomplete = true
          child.stderr.destroy()
        }
        resolveDone()
      }

      child.once('__agent_run_cancel_timeout' as never, finish)

      timeoutHandle = setTimeout(() => {
        timedOut = true
        killGroup(child, 'SIGTERM')
        killEscalationHandle = setTimeout(() => {
          killGroup(child, 'SIGKILL')
          // Bound wait in case a descendant holds pipes open or ignores signals.
          drainHandle = setTimeout(finish, killGraceMs)
        }, cancelGraceMs)
      }, timeoutSeconds * 1000)

      child.once('error', (error) => {
        spawnError = error
        captureIncomplete = true
        finish()
      })

      child.once('exit', (code, sig) => {
        exitCode = code
        exitSignal = sig
        clearTimeout(timeoutHandle)
        const exitAt = performance.now()
        const checkDrain = () => {
          const pipesEnded =
            (!child.stdout || child.stdout.readableEnded) && (!child.stderr || child.stderr.readableEnded)
          if (pipesEnded) {
            finish()
            return
          }
          if (
            performance.now() - exitAt < pipeDrainGraceMs * 4 &&
            performance.now() - lastOutputAt < pipeDrainGraceMs
          ) {
            drainHandle = setTimeout(checkDrain, pipeDrainGraceMs)
            return
          }
          captureIncomplete = true
          killGroup(child, 'SIGKILL')
          finish()
        }
        drainHandle = setTimeout(checkDrain, pipeDrainGraceMs)
      })

      child.once('close', (code, sig) => {
        if (exitCode === null && code !== null) exitCode = code
        if (exitSignal === null && sig !== null) exitSignal = sig
        finish()
      })
    })

    params.signal?.removeEventListener('abort', onAbort)

    let processesStopped = true
    if (child.pid) {
      if (cancelled || timedOut || captureIncomplete || isGroupAlive(child.pid)) {
        processesStopped = await terminateGroup()
      } else {
        processesStopped = !isGroupAlive(child.pid)
      }
    }

    if (cancelled) {
      if (!processesStopped) {
        return {
          kind: 'indeterminate',
          reason: 'shell_cancel_unconfirmed',
          shellReceipt: {
            executionId,
            commandHash,
            cwdRelative,
            state: 'indeterminate',
            exitCode,
            signal: exitSignal,
            processesStopped: false,
            captureIncomplete,
            indeterminateReason: 'shell_cancel_unconfirmed',
          },
        }
      }
      return {
        kind: 'cancelled',
        shellReceipt: {
          executionId,
          commandHash,
          cwdRelative,
          state: 'cancelled',
          exitCode,
          signal: exitSignal,
          processesStopped: true,
          captureIncomplete,
          indeterminateReason: null,
        },
      }
    }

    if (timedOut) {
      return {
        kind: 'indeterminate',
        reason: 'shell_timed_out',
        shellReceipt: {
          executionId,
          commandHash,
          cwdRelative,
          state: 'timed_out',
          exitCode,
          signal: exitSignal,
          processesStopped,
          captureIncomplete,
          indeterminateReason: 'shell_timed_out',
        },
      }
    }

    if (spawnError) {
      return {
        kind: 'indeterminate',
        reason: 'shell_spawn_failed',
        shellReceipt: {
          executionId,
          commandHash,
          cwdRelative,
          state: 'indeterminate',
          exitCode: null,
          signal: null,
          processesStopped,
          captureIncomplete: true,
          indeterminateReason: 'shell_spawn_failed',
        },
      }
    }

    if (exitCode === null || exitSignal !== null) {
      return {
        kind: 'indeterminate',
        reason: 'shell_signaled',
        shellReceipt: {
          executionId,
          commandHash,
          cwdRelative,
          state: 'indeterminate',
          exitCode,
          signal: exitSignal,
          processesStopped,
          captureIncomplete,
          indeterminateReason: 'shell_signaled',
        },
      }
    }

    if (captureIncomplete) {
      return {
        kind: 'indeterminate',
        reason: 'shell_capture_incomplete',
        shellReceipt: {
          executionId,
          commandHash,
          cwdRelative,
          state: 'indeterminate',
          exitCode,
          signal: null,
          processesStopped,
          captureIncomplete: true,
          indeterminateReason: 'shell_capture_incomplete',
        },
      }
    }

    if (!processesStopped) {
      return {
        kind: 'indeterminate',
        reason: 'shell_descendants_running',
        shellReceipt: {
          executionId,
          commandHash,
          cwdRelative,
          state: 'indeterminate',
          exitCode,
          signal: null,
          processesStopped: false,
          captureIncomplete: false,
          indeterminateReason: 'shell_descendants_running',
        },
      }
    }

    const stdoutPage = outputFromOffset(stdout, null, outputLimit)
    const stderrPage = outputFromOffset(stderr, null, outputLimit)
    const okCodes = new Set(params.okExitCodes ?? [0])
    return {
      kind: 'completed',
      result: {
        ok: okCodes.has(exitCode),
        cwd: cwdRelative,
        exitCode,
        signal: null,
        stdout: stdoutPage.text,
        stderr: stderrPage.text,
        stdoutBytes: stdout.totalBytes,
        stderrBytes: stderr.totalBytes,
        stdoutTruncated: stdout.truncated || stdoutPage.truncatedBeforeOffset,
        stderrTruncated: stderr.truncated || stderrPage.truncatedBeforeOffset,
        commandHash,
        commandPreview,
      },
      shellReceipt: {
        executionId,
        commandHash,
        cwdRelative,
        state: 'exited',
        exitCode,
        signal: null,
        processesStopped: true,
        captureIncomplete: false,
        indeterminateReason: null,
      },
    }
  }

  return {
    readFile: async (fence, input) => {
      const workspaceRoot = await resolveRunRoot(fence)
      const path = resolveContainedWorkspacePath(workspaceRoot, input.path)
      if (!existsSync(path)) {
        throw new AgentRunOperationError(404, 'workspace_error', `File does not exist: ${input.path}`)
      }
      if (!statSync(path).isFile()) {
        throw new AgentRunOperationError(400, 'workspace_error', `Path is not a regular file: ${input.path}`)
      }
      const maxBytes = asPositiveInteger(input.maxBytes, 'maxBytes', defaultOutputBytes, maxOutputBytes, 1)
      const buffer = readFileSync(path)
      const isLineMode = input.startLine !== undefined || input.endLine !== undefined
      if (isLineMode) {
        const requestedStartLine = input.startLine ?? 1
        const slice = sliceLineRange(buffer, requestedStartLine, input.endLine, maxBytes)
        if (!slice.found) {
          return {
            path: input.path,
            content: '',
            bytes: buffer.length,
            truncated: false,
            totalLines: slice.totalLines,
          }
        }
        return {
          path: input.path,
          content: buffer.subarray(slice.rangeStartByte, slice.sliceEnd).toString('utf8'),
          bytes: buffer.length,
          truncated: slice.truncated,
          byteOffset: slice.rangeStartByte,
          ...(slice.truncated ? { nextByteOffset: slice.sliceEnd } : {}),
          startLine: requestedStartLine,
          endLine: slice.actualEndLine,
          totalLines: slice.totalLines,
        }
      }
      const offset = input.byteOffset ?? 0
      if (offset >= buffer.length) {
        return {
          path: input.path,
          content: '',
          bytes: buffer.length,
          truncated: false,
          byteOffset: offset,
        }
      }
      const sliceEnd = utf8SafeSliceEnd(buffer, offset, maxBytes)
      const truncated = sliceEnd < buffer.length
      return {
        path: input.path,
        content: buffer.subarray(offset, sliceEnd).toString('utf8'),
        bytes: buffer.length,
        truncated,
        byteOffset: offset,
        ...(truncated ? { nextByteOffset: sliceEnd } : {}),
      }
    },

    search: async (fence, input, signal) => {
      const workspaceRoot = await resolveRunRoot(fence)
      const target = resolveContainedWorkspacePath(workspaceRoot, input.path)
      if (!existsSync(target)) {
        throw new AgentRunOperationError(404, 'workspace_error', `Search path does not exist: ${input.path ?? '.'}`)
      }
      const rgArgs = ['--line-number', '--no-heading', '--color=never', '--hidden']
      for (const exclude of DEFAULT_WORKSPACE_SEARCH_EXCLUDES) {
        rgArgs.push('-g', `!${exclude}/**`)
      }
      for (const glob of input.globs ?? []) {
        if (glob.includes('\0')) {
          throw new AgentRunOperationError(400, 'invalid_arguments', 'globs entries must not contain NUL bytes')
        }
        rgArgs.push('-g', glob)
      }
      if (input.fixedStrings) rgArgs.push('--fixed-strings')
      if (input.caseSensitive === false) rgArgs.push('--ignore-case')
      const directory = statSync(target).isDirectory()
      rgArgs.push('--', input.query, directory ? '.' : basename(target))
      const outcome = await runControlledProcess({
        workspaceRoot,
        command: rgBinary,
        args: rgArgs,
        displayCommand: formatCommand(rgBinary, rgArgs),
        cwd: directory ? target : dirname(target),
        maxOutputBytes: input.maxOutputBytes,
        okExitCodes: [0, 1],
        signal,
      })
      if (outcome.kind === 'cancelled') {
        throw new AgentRunOperationError(409, 'operation_cancelled', 'Workspace search was cancelled')
      }
      if (outcome.kind === 'indeterminate') {
        throw new AgentRunOperationError(502, 'workspace_error', `Workspace search failed: ${outcome.reason}`)
      }
      return outcome.result
    },

    gitRead: async (fence, input, signal) => {
      const workspaceRoot = await resolveRunRoot(fence)
      let gitArgs: string[]
      try {
        gitArgs = readOnlyGitArgs(normalizeCliArgs('git', input.args))
      } catch (error) {
        throw new AgentRunOperationError(
          403,
          'invalid_arguments',
          error instanceof Error ? error.message : 'Git command is not read-only',
          undefined,
          { cause: error },
        )
      }
      const cwd = resolveContainedDirectory(workspaceRoot, input.cwd)
      const outcome = await runControlledProcess({
        workspaceRoot,
        command: gitBinary,
        args: gitArgs,
        displayCommand: formatCommand(gitBinary, gitArgs),
        cwd,
        timeoutSeconds: input.timeoutSeconds,
        maxOutputBytes: input.maxOutputBytes,
        signal,
      })
      if (outcome.kind === 'cancelled') {
        throw new AgentRunOperationError(409, 'operation_cancelled', 'Read-only git inspection was cancelled')
      }
      if (outcome.kind === 'indeterminate') {
        throw new AgentRunOperationError(502, 'workspace_error', `Read-only git inspection failed: ${outcome.reason}`)
      }
      return outcome.result
    },

    gitWrite: async (fence, input, signal) => {
      const workspaceRoot = await resolveRunRoot(fence)
      let gitArgs: string[]
      try {
        gitArgs = normalizeCliArgs('git_write', input.args)
      } catch (error) {
        throw new AgentRunOperationError(
          400,
          'invalid_arguments',
          error instanceof Error ? error.message : 'Invalid git arguments',
          undefined,
          { cause: error },
        )
      }
      const cwd = resolveContainedDirectory(workspaceRoot, input.cwd)
      return runControlledProcess({
        workspaceRoot,
        command: gitBinary,
        args: gitArgs,
        displayCommand: formatCommand(gitBinary, gitArgs),
        cwd,
        timeoutSeconds: input.timeoutSeconds,
        maxOutputBytes: input.maxOutputBytes,
        signal,
      })
    },

    applyPatch: async (fence, input, signal) => {
      const workspaceRoot = await resolveRunRoot(fence)
      const cwd = resolveContainedDirectory(workspaceRoot, input.cwd)
      let changedFiles: string[]
      try {
        changedFiles = validateCodexPatch(workspaceRoot, cwd, input.patch)
      } catch (error) {
        throw new AgentRunOperationError(
          400,
          'workspace_error',
          error instanceof Error ? error.message : 'Invalid Codex patch',
          undefined,
          { cause: error },
        )
      }
      // Verify symlink containment for every file path touched by the patch.
      for (const patchPath of changedFiles) {
        resolveContainedWorkspacePath(workspaceRoot, join(cwd, patchPath))
      }
      const outcome = await runControlledProcess({
        workspaceRoot,
        command: applyPatchBinary,
        args: [],
        displayCommand: 'apply_patch',
        cwd,
        stdin: input.patch,
        timeoutSeconds: input.timeoutSeconds,
        maxOutputBytes: input.maxOutputBytes,
        signal,
      })
      return { ...outcome, changedFiles }
    },

    exec: async (fence, input, signal) => {
      const workspaceRoot = await resolveRunRoot(fence)
      const cwd = resolveContainedDirectory(workspaceRoot, input.cwd)
      return runControlledProcess({
        workspaceRoot,
        command: shellBinary,
        args: ['-lc', input.command],
        displayCommand: input.command,
        cwd,
        timeoutSeconds: input.timeoutSeconds,
        maxOutputBytes: input.maxOutputBytes,
        signal,
      })
    },
  }
}
