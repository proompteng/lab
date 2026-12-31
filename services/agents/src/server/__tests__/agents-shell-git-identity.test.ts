import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'
import { parse } from 'yaml'

const roots: string[] = []
const entrypoint = new URL('../../../scripts/agents-shell-entrypoint.sh', import.meta.url)
const repository = new URL('../../../../../', import.meta.url)
const expectedName = 'Greg Konush'
const expectedEmail = '12027037+gregkonush@users.noreply.github.com'

const readYaml = (path: string) => parse(readFileSync(new URL(path, repository), 'utf8'))

const prepareWorkspace = (overrides: Record<string, string> = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'agents-shell-git-identity-'))
  roots.push(root)
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  mkdirSync(join(home, '.agents', 'skills'), { recursive: true })
  mkdirSync(bin)
  mkdirSync(join(root, 'scripts'))

  // Exercise the real Git bootstrap while isolating unrelated runtime startup.
  for (const command of ['gh', 'bun']) {
    writeFileSync(join(bin, command), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 })
  }
  writeFileSync(join(root, 'scripts/install-agents-shell-pstack.sh'), '#!/usr/bin/env bash\nexit 0\n', {
    mode: 0o755,
  })
  writeFileSync(join(home, '.gitconfig'), '[user]\nname = Stale Identity\nemail = stale@example.invalid\n')

  const checkout = join(root, 'src', 'another-repo')
  const origin = 'https://example.org/team/another-repo.git'
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: home,
    AGENTS_SHELL_CHECKOUT_PATH: checkout,
    AGENTS_SHELL_ORIGIN: origin,
    AGENTS_SHELL_WORKSPACE_ROOT: root,
    AGENTS_SHELL_REPO_BASE_BRANCH: 'trunk',
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    ...overrides,
  }
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, env, encoding: 'utf8', stdio: 'pipe' }).trim()
  const start = () => execFileSync('bash', [entrypoint.pathname], { cwd: root, env, stdio: 'pipe' })
  return { git, start, root, checkout, origin }
}

const prepareCheckout = (overrides: Record<string, string> = {}) => {
  const workspace = prepareWorkspace(overrides)
  const { git, checkout, origin } = workspace
  git('init', '-b', 'trunk', checkout)
  git('-C', checkout, 'remote', 'add', 'origin', origin)
  git('-C', checkout, 'config', 'user.name', 'Stale Local')
  git('-C', checkout, 'config', 'user.email', 'stale-local@example.invalid')
  git('-C', checkout, 'commit', '--allow-empty', '-m', 'seed')
  return workspace
}

const runBootstrap = (overrides: Record<string, string> = {}) => {
  const workspace = prepareCheckout(overrides)
  workspace.start()
  return workspace
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('agents-shell Git identity', () => {
  it('replaces stale global and checkout identities with the configured lab author and committer', () => {
    const { git, checkout } = runBootstrap(readYaml('argocd/applications/agents/values.yaml').agentsShell.env.vars)

    expect(git('config', '--global', 'user.name')).toBe(expectedName)
    expect(git('config', '--global', 'user.email')).toBe(expectedEmail)
    expect(git('-C', checkout, 'config', '--local', 'user.name')).toBe(expectedName)
    expect(git('-C', checkout, 'config', '--local', 'user.email')).toBe(expectedEmail)
    for (const role of ['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT']) {
      expect(git('var', role)).toMatch(
        new RegExp(`^${expectedName} <12027037\\+gregkonush@users\\.noreply\\.github\\.com> \\d+ [+-]\\d{4}$`),
      )
    }
  })

  it('rejects a missing checkout before starting the shell', () => {
    const { start } = prepareWorkspace()
    expect(start).toThrow(/expected a prepared checkout/)
  })

  it.each(['url', 'pushurl'])('leaves a checkout with a mismatched origin %s untouched', (key) => {
    const { git, checkout, start } = prepareCheckout()
    git('-C', checkout, 'config', `remote.origin.${key}`, 'https://example.org/different.git')
    expect(start).toThrow(/configured Git origin/)
    expect(git('-C', checkout, 'config', '--local', 'user.name')).toBe('Stale Local')
    expect(git('-C', checkout, 'config', '--local', 'user.email')).toBe('stale-local@example.invalid')
  })

  it('uses a nested checkout and refuses to infer an identity when none is configured', () => {
    const { git, root } = runBootstrap()
    expect(git('config', '--global', '--get-all', 'safe.directory')).toBe(join(root, 'src', 'another-repo'))
    expect(git('config', '--global', 'init.defaultBranch')).toBe('trunk')
    expect(() => git('var', 'GIT_AUTHOR_IDENT')).toThrow()
    expect(() => git('var', 'GIT_COMMITTER_IDENT')).toThrow()
    expect(() => runBootstrap({ AGENTS_SHELL_GIT_USER_NAME: 'Partial' })).toThrow(/set both/)
  })

  it('preserves explicitly configured operator identity overrides', () => {
    const { git } = runBootstrap({
      AGENTS_SHELL_GIT_USER_NAME: 'Another Operator',
      AGENTS_SHELL_GIT_USER_EMAIL: 'operator@example.invalid',
    })

    expect(git('config', '--global', 'user.name')).toBe('Another Operator')
    expect(git('config', '--global', 'user.email')).toBe('operator@example.invalid')
  })

  it('keeps the native AgentRun identity in the lab deployment only', () => {
    const native = readYaml('argocd/applications/agents/codex-versioncontrolprovider.yaml').spec.defaults
    expect(native.commitAuthorName).toBe(expectedName)
    expect(native.commitAuthorEmail).toBe(expectedEmail)

    const vars = readYaml('argocd/applications/agents/values.yaml').agentsShell.env.vars
    expect(vars.AGENTS_SHELL_GIT_USER_NAME).toBe(native.commitAuthorName)
    expect(vars.AGENTS_SHELL_GIT_USER_EMAIL).toBe(native.commitAuthorEmail)
    const defaults = readYaml('charts/agents/values.yaml').agentsShell.env.vars
    expect(defaults.AGENTS_SHELL_GIT_USER_NAME).toBeUndefined()
    expect(defaults.AGENTS_SHELL_GIT_USER_EMAIL).toBeUndefined()
  })
})
