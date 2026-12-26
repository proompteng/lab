import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { AuthContext } from './auth'
import { AgentsShellRunner } from './runner'
import { testShellConfig } from './test-config'
import { parseWorkspace } from './workspace'

const roots: string[] = []
const auth: AuthContext = {
  subject: 'owner',
  email: null,
  username: null,
  scopes: new Set(['agents-shell.write']),
  payload: {},
}
const settings = {
  AGENTS_SHELL_REPOSITORY: 'example/widgets',
  AGENTS_SHELL_CHECKOUT_PATH: '/data/code/primary',
  AGENTS_SHELL_ORIGIN: 'https://example.test/example/widgets.git',
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const newWorkspace = () => {
  const root = mkdtempSync(join(tmpdir(), 'agents-shell-workspace-'))
  roots.push(root)
  return testShellConfig({
    AGENTS_SHELL_WORKSPACE_ROOT: root,
    AGENTS_SHELL_CHECKOUT_PATH: join(root, 'code', 'primary'),
    AGENTS_SHELL_ORIGIN: join(root, 'example', 'widgets.git'),
    AGENTS_SHELL_REPOSITORY: 'example/widgets',
    AGENTS_SHELL_REPO_BASE_BRANCH: 'trunk',
    AGENTS_SHELL_INTEGRATIONS: '',
    AGENTS_SHELL_AUDIT_LOG_PATH: join(root, 'audit.jsonl'),
  })
}

const git = (...args: string[]) =>
  execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const commit = (directory: string) =>
  git(
    '-C',
    directory,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=test@example.test',
    '-c',
    'commit.gpgSign=false',
    'commit',
    '-am',
    'fixture',
  )

const fixture = () => {
  const config = newWorkspace()
  const { origin, checkoutPath } = config.workspace
  git('init', '--bare', '-b', 'trunk', origin)
  git('clone', origin, checkoutPath)
  writeFileSync(join(checkoutPath, 'version'), 'one\n')
  git('-C', checkoutPath, 'add', 'version')
  commit(checkoutPath)
  git('-C', checkoutPath, 'push', 'origin', 'HEAD:refs/heads/trunk')
  return { config, runner: new AgentsShellRunner(config) }
}

describe('configured workspace', () => {
  it.each([
    ['AGENTS_SHELL_REPOSITORY', ''],
    ['AGENTS_SHELL_REPOSITORY', 'example/..'],
    ['AGENTS_SHELL_ORIGIN', ''],
    ['AGENTS_SHELL_ORIGIN', 'https://user:password@example.test/example/widgets.git'],
    ['AGENTS_SHELL_CHECKOUT_PATH', ''],
    ['AGENTS_SHELL_CHECKOUT_PATH', 'relative'],
    ['AGENTS_SHELL_CHECKOUT_PATH', '/data'],
    ['AGENTS_SHELL_CHECKOUT_PATH', '/data/.agents-shell/settings'],
    ['AGENTS_SHELL_CHECKOUT_PATH', '/data/worktrees/seed'],
    ['AGENTS_SHELL_CHECKOUT_PATH', '/data/../outside'],
    ['AGENTS_SHELL_CHECKOUT_PATH', '/outside/checkout'],
  ])('rejects invalid %s = %s', (key, value) => {
    expect(() => parseWorkspace({ ...settings, [key]: value }, '/data')).toThrow()
  })

  it('checks the configured fetch and push origins before creating any worktrees', async () => {
    const { config, runner } = fixture()
    const { checkoutPath, worktreeRoot, origin } = config.workspace
    for (const option of ['url', 'pushurl']) {
      git('-C', checkoutPath, 'config', 'remote.origin.' + option, origin + '-different')
      await expect(runner.openRepoSession({}, auth)).rejects.toThrow('configured Git origin')
      expect(existsSync(worktreeRoot)).toBe(false)
      git('-C', checkoutPath, 'config', 'remote.origin.' + option, origin)
    }
    const alias = join(config.workspaceRoot, 'alias')
    symlinkSync(checkoutPath, alias)
    const renamed = new AgentsShellRunner({ ...config, workspace: { ...config.workspace, checkoutPath: alias } })
    await expect(renamed.openRepoSession({}, auth)).rejects.toThrow('symbolic links')
  })

  it('isolates concurrent sessions on a nested checkout and retains dirty work only on the original volume', async () => {
    const { config, runner } = fixture()
    const [first, second] = await Promise.all([runner.openRepoSession({}, auth), runner.openRepoSession({}, auth)])
    expect(first.baseBranch).toBe('trunk')
    expect(first.headSha).toBe(git('-C', config.workspace.checkoutPath, 'rev-parse', 'HEAD'))
    expect(first.worktree).toContain(join(config.workspaceRoot, 'worktrees', 'widgets') + '/')
    expect(second.worktree).not.toBe(first.worktree)
    writeFileSync(join(first.worktree, 'version'), 'two\n')
    expect(git('-C', first.worktree, 'diff', '--name-only')).toBe('version')
    expect(git('-C', second.worktree, 'diff', '--name-only')).toBe('')
    await runner.closeRepoSession(second, auth)
    expect(existsSync(second.worktree)).toBe(false)
    await expect(runner.closeRepoSession(first, auth)).rejects.toThrow('uncommitted changes')
    const restarted = new AgentsShellRunner(config)
    await expect(restarted.repoSessionStatus(first.sessionId, { ...auth, subject: 'other' })).rejects.toMatchObject({
      code: 'REPO_SESSION_FORBIDDEN',
    })
    expect(readFileSync(join(first.worktree, 'version'), 'utf8')).toBe('two\n')
    commit(first.worktree)
    await expect(restarted.repoSessionStatus(first.sessionId, auth)).resolves.toMatchObject({
      ahead: 1,
      behind: 0,
      dirty: false,
    })
    const replacement = new AgentsShellRunner(newWorkspace())
    await expect(replacement.repoSessionStatus(first.sessionId, auth)).rejects.toThrow('unknown repo session')
    await restarted.closeRepoSession(first, auth)
  })

  it('refuses to reattach persisted sessions after an identity or origin change without deleting their metadata', async () => {
    const { config, runner } = fixture()
    const session = await runner.openRepoSession({}, auth)
    const { workspace } = config
    for (const change of [
      { repository: 'other/widgets' },
      { checkoutPath: workspace.checkoutPath + '-other' },
      { origin: workspace.origin + '-other' },
    ]) {
      expect(() => new AgentsShellRunner({ ...config, workspace: { ...workspace, ...change } })).toThrow(
        'configured checkout',
      )
    }
    git('-C', workspace.checkoutPath, 'remote', 'set-url', 'origin', workspace.origin + '-other')
    expect(() => new AgentsShellRunner(config)).toThrow('configured Git origin')
    git('-C', workspace.checkoutPath, 'remote', 'set-url', 'origin', workspace.origin)
    await new AgentsShellRunner(config).closeRepoSession(session, auth)
  })
})
