import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import type { AuthContext } from './auth'
import { AgentsShellRuntimeError } from './errors'
import { requireWorkspaceDirectory, verifyCheckout, type Workspace } from './workspace'
import { isInsidePath } from './workspace-policy'

export type RepoSession = {
  id: string
  ownerSubject: string
  baseBranch: string
  baseSha: string
  branch: string
  worktree: string
  createdAt: string
}

type RepoSessionRecord = {
  session: RepoSession
  closing: boolean
  activeOperations: number
  idleWaiters: Set<() => void>
}

const repoSessionRecord = (session: RepoSession): RepoSessionRecord => ({
  session,
  closing: false,
  activeOperations: 0,
  idleWaiters: new Set(),
})

const slugify = (value: string) => {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return (slug || 'session').slice(0, 40).replace(/-+$/g, '') || 'session'
}

export const createRepoSessionIdentity = (worktreeRoot: string, name?: string | null) => {
  const suffix = randomUUID().slice(0, 8)
  const slug = slugify(name ?? 'session')
  return {
    id: `repo-${slug}-${suffix}`,
    branch: `codex/${slug}-${suffix}`,
    worktree: join(worktreeRoot, `${slug}-${suffix}`),
  }
}

export class RepoSessionStore {
  private readonly sessions = new Map<string, RepoSessionRecord>()
  private readonly metadataRoot: string
  constructor(
    private readonly workspaceRoot: string,
    private readonly workspace: Workspace,
  ) {
    this.metadataRoot = resolve(workspaceRoot, '.agents-shell', 'repo-sessions')
    mkdirSync(this.metadataRoot, { recursive: true })
    requireWorkspaceDirectory(workspaceRoot, this.metadataRoot)
    this.loadPersistedSessions()
  }

  private metadataPath(sessionId: string) {
    return join(this.metadataRoot, `${sessionId}.json`)
  }

  private parsePersistedSession(value: unknown, path: string): RepoSession {
    if (typeof value !== 'object' || value === null) throw new Error(`invalid persisted repo session: ${path}`)
    const record = value as Record<string, unknown>
    if (
      record.repository !== this.workspace.repository ||
      record.origin !== this.workspace.origin ||
      record.checkoutPath !== this.workspace.checkoutPath
    ) {
      throw new Error(`persisted repo session does not match the configured checkout: ${path}`)
    }
    const fields = ['id', 'ownerSubject', 'baseBranch', 'baseSha', 'branch', 'worktree', 'createdAt'] as const
    if (fields.some((field) => typeof record[field] !== 'string' || record[field].length === 0)) {
      throw new Error(`invalid persisted repo session: ${path}`)
    }
    const session = record as RepoSession
    if (
      !/^[\w-]+$/.test(session.id) ||
      this.metadataPath(session.id) !== path ||
      dirname(resolve(session.worktree)) !== this.workspace.worktreeRoot
    ) {
      throw new Error(`invalid persisted repo session paths: ${path}`)
    }
    requireWorkspaceDirectory(this.workspaceRoot, session.worktree)
    return session
  }

  private loadPersistedSessions() {
    for (const entry of readdirSync(this.metadataRoot, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const path = join(this.metadataRoot, entry.name)
      const session = this.parsePersistedSession(JSON.parse(readFileSync(path, 'utf8')), path)
      this.sessions.set(session.id, repoSessionRecord(session))
    }
    if (this.sessions.size) verifyCheckout(this.workspaceRoot, this.workspace)
  }

  private persist(session: RepoSession) {
    const path = this.metadataPath(session.id)
    const temporaryPath = `${path}.${randomUUID()}.tmp`
    const { repository, origin, checkoutPath } = this.workspace
    writeFileSync(temporaryPath, `${JSON.stringify({ ...session, repository, origin, checkoutPath })}\n`, {
      mode: 0o600,
    })
    renameSync(temporaryPath, path)
  }

  private recordForPath(path: string) {
    const candidate = resolve(path)
    return Array.from(this.sessions.values()).find((record) => isInsidePath(record.session.worktree, candidate)) ?? null
  }

  private requireRecord(record: RepoSessionRecord, auth: AuthContext, options: { allowClosing?: boolean } = {}) {
    if (record.session.ownerSubject !== auth.subject) {
      throw new AgentsShellRuntimeError({
        code: 'REPO_SESSION_FORBIDDEN',
        message: `repo session is owned by another subject: ${record.session.id}. Use your own sessionId, or ${this.workspace.checkoutPath} for shared read-only inspection. Do not retry this worktree.`,
      })
    }
    if (record.closing && !options.allowClosing) throw new Error(`repo session is closing: ${record.session.id}`)
    return record
  }

  set(session: RepoSession) {
    this.persist(session)
    this.sessions.set(session.id, repoSessionRecord(session))
    return session
  }

  require(sessionId: string, auth: AuthContext, options: { allowClosing?: boolean } = {}) {
    const record = this.sessions.get(sessionId)
    if (!record) throw new Error(`unknown repo session: ${sessionId}`)
    return this.requireRecord(record, auth, options).session
  }

  requireForPath(path: string, auth: AuthContext, options: { allowClosing?: boolean } = {}) {
    const record = this.recordForPath(path)
    return record ? this.requireRecord(record, auth, options).session : null
  }

  beginClose(sessionId: string, auth: AuthContext) {
    const record = this.sessions.get(sessionId)
    if (!record) throw new Error(`unknown repo session: ${sessionId}`)
    this.requireRecord(record, auth, { allowClosing: true })
    if (record.closing) throw new Error(`repo session is already closing: ${sessionId}`)
    record.closing = true
    return record.session
  }

  cancelClose(sessionId: string) {
    const record = this.sessions.get(sessionId)
    if (record) record.closing = false
  }

  acquire(sessionId: string, auth: AuthContext, options: { allowClosing?: boolean } = {}) {
    const session = this.require(sessionId, auth, options)
    const record = this.sessions.get(sessionId)
    if (!record) throw new Error(`unknown repo session: ${sessionId}`)
    record.activeOperations += 1
    return session
  }

  acquireForPath(path: string, auth: AuthContext, options: { allowClosing?: boolean } = {}) {
    const record = this.recordForPath(path)
    if (!record) return null
    this.requireRecord(record, auth, options)
    record.activeOperations += 1
    return record.session
  }

  release(sessionId: string) {
    const record = this.sessions.get(sessionId)
    if (!record) return
    record.activeOperations = Math.max(0, record.activeOperations - 1)
    if (record.activeOperations !== 0) return
    for (const resolveWaiter of record.idleWaiters) resolveWaiter()
    record.idleWaiters.clear()
  }

  waitForIdle(sessionId: string, auth: AuthContext) {
    this.require(sessionId, auth, { allowClosing: true })
    const record = this.sessions.get(sessionId)
    if (!record || record.activeOperations === 0) return Promise.resolve()
    return new Promise<void>((resolvePromise) => record.idleWaiters.add(resolvePromise))
  }

  delete(sessionId: string) {
    const deleted = this.sessions.delete(sessionId)
    try {
      unlinkSync(this.metadataPath(sessionId))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    return deleted
  }
}
