import { spawnSync } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'

import { resolveWorkspacePath } from './workspace-policy'

export type Workspace = {
  repository: string
  origin: string
  checkoutPath: string
  worktreeRoot: string
}

export const parseWorkspace = (env: NodeJS.ProcessEnv, workspaceRoot: string): Workspace => {
  const repository = env.AGENTS_SHELL_REPOSITORY?.trim()
  const origin = env.AGENTS_SHELL_ORIGIN?.trim()
  const checkout = env.AGENTS_SHELL_CHECKOUT_PATH
  if (!repository || !/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(repository)) {
    throw new Error('AGENTS_SHELL_REPOSITORY must be owner/name')
  }
  if (!origin || /[\r\n]/.test(origin) || origin.includes('\0')) throw new Error('AGENTS_SHELL_ORIGIN is required')
  if (!isAbsolute(origin) && !/^[\w.-]+@[\w.-]+:[^\s]+$/.test(origin)) {
    const url = URL.parse(origin)
    if (
      !url ||
      !['https:', 'http:', 'ssh:', 'git:', 'file:'].includes(url.protocol) ||
      (url.username && url.protocol !== 'ssh:') ||
      url.password ||
      url.search ||
      url.hash
    ) {
      throw new Error('AGENTS_SHELL_ORIGIN must be a Git origin without embedded credentials')
    }
  }
  if (workspaceRoot === '/' || workspaceRoot !== resolve(workspaceRoot)) {
    throw new Error('AGENTS_SHELL_WORKSPACE_ROOT must be a dedicated absolute directory')
  }
  if (!checkout || checkout !== resolve(checkout))
    throw new Error('AGENTS_SHELL_CHECKOUT_PATH must be absolute and normalized')
  const checkoutPath = resolveWorkspacePath(workspaceRoot, checkout)
  const [topLevel] = relative(workspaceRoot, checkoutPath).split('/')
  if (!topLevel || topLevel === 'worktrees' || topLevel === '.agents-shell') {
    throw new Error('AGENTS_SHELL_CHECKOUT_PATH must be a dedicated checkout under the workspace')
  }
  return { repository, origin, checkoutPath, worktreeRoot: join(workspaceRoot, 'worktrees', basename(repository)) }
}

export const verifyCheckoutArgs = (workspace: Workspace) => [
  '-ec',
  'test -e .git && test "$(git remote get-url --all origin)" = "$1" && test "$(git remote get-url --push --all origin)" = "$1"',
  'check-origin',
  workspace.origin,
]

export const requireWorkspaceDirectory = (root: string, directory: string) => {
  const target = resolveWorkspacePath(root, directory)
  if (!statSync(target).isDirectory()) throw new Error('expected a workspace directory')
  if (realpathSync(target) !== resolve(realpathSync(root), relative(root, target))) {
    throw new Error('managed workspace directories must not use symbolic links')
  }
  return target
}

export const verifyCheckout = (workspaceRoot: string, workspace: Workspace) => {
  const cwd = requireWorkspaceDirectory(workspaceRoot, workspace.checkoutPath)
  const result = spawnSync('/bin/sh', verifyCheckoutArgs(workspace), { cwd, timeout: 5000, stdio: 'ignore' })
  if (result.status !== 0) throw new Error('checkout does not match the configured Git origin')
}
