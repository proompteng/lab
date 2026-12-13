import { Webhooks } from '@octokit/webhooks'
import * as restate from '@restatedev/restate-sdk'
import { Effect } from 'effect'
import { describe, expect, it, vi } from 'vitest'
import {
  approvalBody,
  approvalObjectKey,
  approvalServiceName,
  approvalSignaturePayload,
  riskSignaturePayload,
  type ApprovalCommand,
  type SignedApprovalCommand,
} from './contracts'
import { startGithubFixture } from './github.integration.test-support'
import { defaultApprovalCoalesceDelayMs, makeApprovalOwner, type ApprovalObjectState } from './owner'

interface ScheduledSend {
  service: string
  method: string
  key?: string
  parameter: unknown
  delay?: restate.Duration | number
  idempotencyKey?: string
}

const createOwnerHarness = async (options: { webhookSecret?: string; coalesceDelayMs?: number } = {}) => {
  const secret = options.webhookSecret ?? 'test-webhook-secret'
  const webhooks = new Webhooks({ secret })
  const github = await startGithubFixture()
  const owner = makeApprovalOwner({
    github: {
      token: 'test-token',
      ackReaction: '+1',
      apiBaseUrl: github.origin,
      userAgent: 'froussard-unit-test',
    },
    webhookSecret: secret,
    coalesceDelayMs: options.coalesceDelayMs ?? defaultApprovalCoalesceDelayMs,
  })
  const handlers = (
    owner as unknown as {
      object: {
        approve: (ctx: restate.ObjectContext<ApprovalObjectState>, candidate: unknown) => Promise<unknown>
        reconcile: (ctx: restate.ObjectContext<ApprovalObjectState>, candidate: unknown) => Promise<unknown>
      }
    }
  ).object

  const kv = new Map<string, Map<string, unknown>>()
  const sends: ScheduledSend[] = []
  let nextInvocation = 1
  const locks = new Map<string, Promise<void>>()

  const withExclusiveLock = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const previous = locks.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    locks.set(key, current)
    await previous
    try {
      return await fn()
    } finally {
      release()
      if (locks.get(key) === current) locks.delete(key)
    }
  }

  const makeContext = (
    key: string,
    invocationId: string,
    idempotencyKey: string | undefined,
    journal: {
      gets: Map<number, unknown>
      runs: Map<string, unknown>
    },
    stagedSends: ScheduledSend[],
    stagedWrites: Map<string, unknown>,
  ): restate.ObjectContext<ApprovalObjectState> => {
    let getIndex = 0
    let objectState = kv.get(key)
    if (!objectState) {
      objectState = new Map<string, unknown>()
      kv.set(key, objectState)
    }
    const baseState = objectState
    const ctx = {
      key,
      get: async (name: string) => {
        const index = getIndex++
        if (journal.gets.has(index)) return journal.gets.get(index) ?? null
        const value = stagedWrites.has(name) ? stagedWrites.get(name) : baseState.get(name)
        const snapshot = value === undefined ? null : structuredClone(value)
        journal.gets.set(index, snapshot)
        return snapshot
      },
      set: (name: string, value: unknown) => {
        stagedWrites.set(name, structuredClone(value))
      },
      clear: (name: string) => {
        stagedWrites.set(name, undefined)
      },
      clearAll: () => {
        for (const existingKey of baseState.keys()) stagedWrites.set(existingKey, undefined)
        for (const existingKey of stagedWrites.keys()) stagedWrites.set(existingKey, undefined)
      },
      stateKeys: async () => [...baseState.keys()],
      run: async <T>(nameOrAction: string | (() => Promise<T> | T), maybeAction?: () => Promise<T> | T) => {
        const name = typeof nameOrAction === 'string' ? nameOrAction : 'anonymous'
        const action = typeof nameOrAction === 'function' ? nameOrAction : maybeAction
        if (!action) throw new Error('Missing ctx.run action')
        if (journal.runs.has(name)) return structuredClone(journal.runs.get(name)) as T
        const result = await action()
        journal.runs.set(name, structuredClone(result))
        return result
      },
      genericSend: (send: ScheduledSend) => {
        stagedSends.push(send)
        return {
          invocationId: Promise.resolve(`inv_send_${sends.length + stagedSends.length}` as restate.InvocationId),
        }
      },
      request: () => ({
        id: invocationId as restate.InvocationId,
        idempotencyKey,
      }),
    }
    return ctx as unknown as restate.ObjectContext<ApprovalObjectState>
  }

  const commitStaged = (key: string, stagedWrites: Map<string, unknown>, stagedSends: ScheduledSend[]) => {
    let objectState = kv.get(key)
    if (!objectState) {
      objectState = new Map<string, unknown>()
      kv.set(key, objectState)
    }
    for (const [name, value] of stagedWrites.entries()) {
      if (value === undefined) objectState.delete(name)
      else objectState.set(name, value)
    }
    sends.push(...stagedSends)
  }

  const invokeHandler = async (
    method: 'approve' | 'reconcile',
    key: string,
    payload: unknown,
    options?: { idempotencyKey?: string; retryUntilSettled?: boolean },
  ) => {
    const invocationId = `inv_${nextInvocation++}`
    return withExclusiveLock(key, async () => {
      const journal = { gets: new Map<number, unknown>(), runs: new Map<string, unknown>() }
      for (let attempt = 1; attempt <= (options?.retryUntilSettled ? 5 : 1); attempt++) {
        const stagedSends: ScheduledSend[] = []
        const stagedWrites = new Map<string, unknown>()
        const ctx = makeContext(key, invocationId, options?.idempotencyKey, journal, stagedSends, stagedWrites)
        try {
          const result = await handlers[method](ctx, payload)
          commitStaged(key, stagedWrites, stagedSends)
          return result
        } catch (error) {
          if (error instanceof restate.TerminalError) {
            commitStaged(key, stagedWrites, stagedSends)
            throw error
          }
          if (!options?.retryUntilSettled || attempt === 5) throw error
        }
      }
      throw new Error('Exhausted attempts')
    })
  }

  const sign = async (command: ApprovalCommand, secretOverride?: string): Promise<SignedApprovalCommand> => {
    const signer = secretOverride ? new Webhooks({ secret: secretOverride }) : webhooks
    return {
      ...command,
      signature: await signer.sign(approvalSignaturePayload(command)),
    }
  }

  const approve = (command: SignedApprovalCommand, key = approvalObjectKey(command)) =>
    invokeHandler('approve', key, command, { idempotencyKey: command.deliveryId })

  const drainNextReconcile = async (retryUntilSettled = false) => {
    const next = sends.shift()
    if (!next) return null
    expect(next.service).toBe(approvalServiceName)
    expect(next.method).toBe('reconcile')
    return invokeHandler('reconcile', next.key ?? '', next.parameter, {
      idempotencyKey: next.idempotencyKey,
      retryUntilSettled,
    })
  }

  return {
    github,
    kv,
    sends,
    sign,
    approve,
    reconcile: (key: string, payload: unknown, idempotencyKey?: string) =>
      invokeHandler('reconcile', key, payload, { idempotencyKey }),
    drainNextReconcile,
    stop: () => github.stop(),
  }
}

describe('makeApprovalOwner durable coalescing', () => {
  it('coalesces a 20-event CI burst into one delayed reconciliation and handles the last event', async () => {
    const harness = await createOwnerHarness({ coalesceDelayMs: 5_000 })
    try {
      harness.github.state.ci = 'in_progress'
      harness.github.state.checkSuiteId = 101
      const commands = await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          harness.sign({ repositoryFullName: 'proompteng/lab', pullNumber: 17141, deliveryId: `burst-${index + 1}` }),
        ),
      )

      const responses = await Promise.all(commands.map((cmd) => harness.approve(cmd)))
      expect(responses[0]).toMatchObject({ status: 'SCHEDULED', deliveryId: 'burst-1' })
      const reconcileKey = (responses[0] as { reconcileKey: string }).reconcileKey
      expect(
        responses
          .slice(1)
          .every(
            (response) =>
              (response as { status: string; reconcileKey: string }).status === 'COALESCED' &&
              (response as { reconcileKey: string }).reconcileKey === reconcileKey,
          ),
      ).toBe(true)
      expect(harness.sends).toHaveLength(1)
      expect(harness.sends[0]).toMatchObject({
        service: approvalServiceName,
        method: 'reconcile',
        key: 'proompteng/lab#17141',
        delay: { milliseconds: 5_000 },
        idempotencyKey: reconcileKey,
      })
      // Zero GitHub reads occurred during the burst enqueue itself.
      expect(harness.github.state.requestCount).toBe(0)
      // Pending durable state retained the LAST event in the burst.
      expect(harness.kv.get('proompteng/lab#17141')?.get('pending')).toMatchObject({
        reconcileKey,
        command: { deliveryId: 'burst-20' },
      })

      // Single coalesced evaluation while CI is still running makes minimal reads (pulls + graphql + check-runs only).
      expect(await harness.drainNextReconcile()).toEqual({ status: 'NOT_READY' })
      expect(harness.github.state.pullReads).toBe(1)
      expect(harness.github.state.checkRunReads).toBe(1)
      expect(harness.github.state.workflowRunReads).toBe(0)
      expect(harness.github.state.statusReads).toBe(0)
      expect(harness.github.state.reactionReads).toBe(0)
      expect(harness.github.state.approvalPosts).toBe(0)
      expect(harness.kv.get('proompteng/lab#17141')?.has('pending')).toBe(false)

      // CI completes; another 10-event burst approves once on the final state.
      harness.github.state.ci = 'success'
      const completionCommands = await Promise.all(
        Array.from({ length: 10 }, (_, index) =>
          harness.sign({ repositoryFullName: 'proompteng/lab', pullNumber: 17141, deliveryId: `done-${index + 1}` }),
        ),
      )
      await Promise.all(completionCommands.map((cmd) => harness.approve(cmd)))
      expect(harness.sends).toHaveLength(1)
      expect(await harness.drainNextReconcile()).toMatchObject({ status: 'APPROVED', reviewId: 1 })
      expect(harness.github.state.draftPosts).toBe(1)
      expect(harness.github.state.approvalPosts).toBe(1)
      expect(harness.github.state.workflowRunReads).toBe(0)

      // Post-approval burst coalesces and live-verifies the validated checkpoint in 2 REST reads (pulls + review/{id}).
      const beforePostApprovalRequests = harness.github.state.requestCount
      const beforePostApprovalRest = harness.github.state.restRequestCount
      const postCommands = await Promise.all(
        Array.from({ length: 5 }, (_, index) =>
          harness.sign({ repositoryFullName: 'proompteng/lab', pullNumber: 17141, deliveryId: `after-${index + 1}` }),
        ),
      )
      await Promise.all(postCommands.map((cmd) => harness.approve(cmd)))
      expect(harness.sends).toHaveLength(1)
      expect(await harness.drainNextReconcile()).toMatchObject({ status: 'APPROVED', reviewId: 1 })
      expect(harness.github.state.draftPosts).toBe(1)
      expect(harness.github.state.approvalPosts).toBe(1)
      expect(harness.github.state.requestCount - beforePostApprovalRequests).toBe(2)
      expect(harness.github.state.restRequestCount - beforePostApprovalRest).toBe(2)
    } finally {
      await harness.stop()
    }
  })

  it('reduces the 32-failure + new-head-approval + 12-post-approval burst benchmark and preserves dismissal reapproval', async () => {
    const harness = await createOwnerHarness({ coalesceDelayMs: 5_000 })
    try {
      // Phase 1: 32 simultaneous approval deliveries while CI is failing (baseline: 160 total, 128 REST).
      harness.github.state.ci = 'failure'
      const failureBurst = await Promise.all(
        Array.from({ length: 32 }, (_, index) =>
          harness.sign({ repositoryFullName: 'proompteng/lab', pullNumber: 17147, deliveryId: `fail-${index + 1}` }),
        ),
      )
      await Promise.all(failureBurst.map((cmd) => harness.approve(cmd)))
      expect(harness.sends).toHaveLength(1)
      expect(await harness.drainNextReconcile()).toEqual({ status: 'NOT_READY' })
      expect(harness.github.state.requestCount).toBe(3)
      expect(harness.github.state.restRequestCount).toBe(2)
      expect(harness.github.state.graphqlReads).toBe(1)

      // Phase 2: new head + 1 passing event submits 1 approval (baseline: +22).
      const beforeApproval = harness.github.state.requestCount
      const beforeApprovalRest = harness.github.state.restRequestCount
      harness.github.state.head = 'b'.repeat(40)
      harness.github.state.ci = 'success'
      await harness.approve(
        await harness.sign({ repositoryFullName: 'proompteng/lab', pullNumber: 17147, deliveryId: 'pass-1' }),
      )
      expect(await harness.drainNextReconcile()).toMatchObject({ status: 'APPROVED', reviewId: 1 })
      expect(harness.github.state.approvalPosts).toBe(1)
      expect(harness.github.state.requestCount - beforeApproval).toBe(22)
      expect(harness.github.state.restRequestCount - beforeApprovalRest).toBe(20)

      // Phase 3: 12 concurrent events after approval on same head (baseline: +216 total, +192 REST).
      const beforePostBurst = harness.github.state.requestCount
      const beforePostBurstRest = harness.github.state.restRequestCount
      const postBurst = await Promise.all(
        Array.from({ length: 12 }, (_, index) =>
          harness.sign({ repositoryFullName: 'proompteng/lab', pullNumber: 17147, deliveryId: `post-${index + 1}` }),
        ),
      )
      await Promise.all(postBurst.map((cmd) => harness.approve(cmd)))
      expect(harness.sends).toHaveLength(1)
      expect(await harness.drainNextReconcile()).toMatchObject({ status: 'APPROVED', reviewId: 1 })
      expect(harness.github.state.requestCount - beforePostBurst).toBe(2)
      expect(harness.github.state.restRequestCount - beforePostBurstRest).toBe(2)
      // Total across all 3 phases: 27 requests (24 REST) vs 398 requests (340 REST) baseline.
      expect(harness.github.state.requestCount).toBe(27)
      expect(harness.github.state.restRequestCount).toBe(24)

      // Spaced same-head confirmations (e.g. #17147 spaced ~7s apart) each take only 2 REST reads and 0 GraphQL.
      const beforeSpaced = harness.github.state.requestCount
      const beforeSpacedGql = harness.github.state.graphqlReads
      for (let i = 1; i <= 3; i++) {
        await harness.approve(
          await harness.sign({ repositoryFullName: 'proompteng/lab', pullNumber: 17147, deliveryId: `spaced-${i}` }),
        )
        expect(await harness.drainNextReconcile()).toMatchObject({ status: 'APPROVED', reviewId: 1 })
      }
      expect(harness.github.state.requestCount - beforeSpaced).toBe(6)
      expect(harness.github.state.graphqlReads - beforeSpacedGql).toBe(0)

      // Dismissing the approval on the same head forces full re-read and re-approves when ready.
      const approved = harness.github.state.reviews.get(1)
      if (!approved) throw new Error('Expected review 1')
      approved.state = 'DISMISSED'
      await harness.approve(
        await harness.sign({ repositoryFullName: 'proompteng/lab', pullNumber: 17147, deliveryId: 'dismissed-1' }),
      )
      expect(await harness.drainNextReconcile()).toMatchObject({ status: 'APPROVED', reviewId: 2 })
      expect(harness.github.state.approvalPosts).toBe(2)
      expect(harness.github.state.reviews.get(2)).toMatchObject({ state: 'APPROVED', commit_id: 'b'.repeat(40) })

      // Pushing a new head after approval forces full readiness and approves the new head.
      harness.github.state.head = 'd'.repeat(40)
      await harness.approve(
        await harness.sign({ repositoryFullName: 'proompteng/lab', pullNumber: 17147, deliveryId: 'new-head-1' }),
      )
      expect(await harness.drainNextReconcile()).toMatchObject({ status: 'APPROVED', reviewId: 3 })
      expect(harness.github.state.approvalPosts).toBe(3)
      expect(harness.github.state.reviews.get(3)).toMatchObject({ state: 'APPROVED', commit_id: 'd'.repeat(40) })
    } finally {
      await harness.stop()
    }
  })

  it('schedules a fresh reconciliation when a new push or last event races an in-flight read', async () => {
    const harness = await createOwnerHarness({ coalesceDelayMs: 2_000 })
    try {
      harness.github.state.head = 'a'.repeat(40)
      harness.github.state.ci = 'in_progress'
      const first = await harness.sign({ repositoryFullName: 'proompteng/lab', pullNumber: 42, deliveryId: 'd-1' })
      await harness.approve(first)
      expect(harness.sends).toHaveLength(1)

      const enteredRead = Promise.withResolvers<void>()
      const releaseRead = Promise.withResolvers<void>()
      harness.github.state.beforePullRead = async () => {
        harness.github.state.beforePullRead = async () => {}
        enteredRead.resolve()
        await releaseRead.promise
      }

      const inFlight = harness.drainNextReconcile()
      await enteredRead.promise

      // New push + passing CI arrives while the first reconcile is blocked mid-read.
      harness.github.state.head = 'b'.repeat(40)
      harness.github.state.ci = 'success'
      const racing = await harness.sign({ repositoryFullName: 'proompteng/lab', pullNumber: 42, deliveryId: 'd-push' })
      const queuedApprove = harness.approve(racing)

      // First reconcile observes old snapshot/result (here we simulate stale NOT_READY by holding ci='in_progress' during read 1).
      harness.github.state.ci = 'in_progress'
      releaseRead.resolve()
      expect(await inFlight).toEqual({ status: 'NOT_READY' })

      // Queued approve now acquires the exclusive lock, sees pending cleared, and schedules reconcile #2.
      expect(await queuedApprove).toMatchObject({ status: 'SCHEDULED', deliveryId: 'd-push' })
      expect(harness.sends).toHaveLength(1)

      harness.github.state.ci = 'success'
      expect(await harness.drainNextReconcile()).toMatchObject({ status: 'APPROVED', reviewId: 1 })
      expect([...harness.github.state.reviews.values()]).toMatchObject([
        { state: 'APPROVED', commit_id: 'b'.repeat(40), body: approvalBody('b'.repeat(40)) },
      ])
    } finally {
      await harness.stop()
    }
  })

  it('retains the command across reconcile crashes and retries without duplicating approval', async () => {
    const harness = await createOwnerHarness({ coalesceDelayMs: 1_000 })
    try {
      const cmd = await harness.sign({ repositoryFullName: 'proompteng/lab', pullNumber: 77, deliveryId: 'd-crash' })
      await harness.approve(cmd)

      // Inject a transient 503 on the first pull request read inside reconcile.
      let failedOnce = false
      harness.github.state.failNextPullStatus = 503
      harness.github.state.beforePullRead = async () => {
        if (!failedOnce) failedOnce = true
      }

      const result = await harness.drainNextReconcile(true)
      expect(result).toMatchObject({ status: 'APPROVED', reviewId: 1 })
      expect(failedOnce).toBe(true)
      expect(harness.github.state.draftPosts).toBe(1)
      expect(harness.github.state.approvalPosts).toBe(1)
    } finally {
      await harness.stop()
    }
  })

  it('recovers cleanly if persisted pending state was signed with a rotated secret', async () => {
    const harness = await createOwnerHarness({ webhookSecret: 'new-secret', coalesceDelayMs: 1_000 })
    try {
      const stale = await harness.sign(
        { repositoryFullName: 'proompteng/lab', pullNumber: 88, deliveryId: 'old-secret-delivery' },
        'old-secret',
      )
      harness.kv.set(
        'proompteng/lab#88',
        new Map<string, unknown>([['pending', { command: stale, reconcileKey: 'reconcile:stale' }]]),
      )

      const fresh = await harness.sign({
        repositoryFullName: 'proompteng/lab',
        pullNumber: 88,
        deliveryId: 'new-secret-delivery',
      })
      const scheduled = await harness.approve(fresh)
      expect(scheduled).toMatchObject({ status: 'SCHEDULED', deliveryId: 'new-secret-delivery' })
      expect(harness.sends).toHaveLength(1)
      expect(await harness.drainNextReconcile()).toMatchObject({ status: 'APPROVED' })
    } finally {
      await harness.stop()
    }
  })

  it('rejects invalid and forged commands on both approve and reconcile without mutating state or reading GitHub', async () => {
    const harness = await createOwnerHarness({ coalesceDelayMs: 1_000 })
    try {
      const valid = await harness.sign({ repositoryFullName: 'proompteng/lab', pullNumber: 99, deliveryId: 'd-valid' })
      const riskSig = await new Webhooks({ secret: 'test-webhook-secret' }).sign(riskSignaturePayload(valid))
      const forged = { ...valid, signature: 'sha256=' + '0'.repeat(64) }

      await expect(harness.approve(forged)).rejects.toThrow('Approval command authentication failed')
      await expect(harness.approve({ ...valid, signature: riskSig })).rejects.toThrow(
        'Approval command authentication failed',
      )
      await expect(harness.approve(valid, 'proompteng/lab#100')).rejects.toThrow(
        'Approval command authentication failed',
      )
      await expect(harness.reconcile('proompteng/lab#99', forged)).rejects.toThrow(
        'Approval command authentication failed',
      )
      await expect(harness.reconcile('proompteng/lab#100', valid)).rejects.toThrow(
        'Approval command authentication failed',
      )

      // Valid reconcile with no pending entry or mismatched reconcileKey is a no-op with 0 GitHub reads.
      expect(await harness.reconcile('proompteng/lab#99', valid, 'reconcile:none')).toEqual({ status: 'NOOP' })
      await harness.approve(valid)
      expect(await harness.reconcile('proompteng/lab#99', valid, 'reconcile:wrong-key')).toEqual({ status: 'NOOP' })
      expect(harness.kv.get('proompteng/lab#99')?.has('pending')).toBe(true)
      expect(harness.github.state.requestCount).toBe(0)
    } finally {
      await harness.stop()
    }
  })

  it('validates coalesceDelayMs bounds', () => {
    const base = {
      github: { token: 't', ackReaction: '+1', apiBaseUrl: 'http://127.0.0.1', userAgent: 'test' },
      webhookSecret: 'secret',
      githubService: {
        fetchPullRequest: vi.fn(() => Effect.succeed({ ok: false as const, reason: 'not-found' as const })),
        listPullRequestReviewThreads: vi.fn(() => Effect.succeed({ ok: true as const, threads: [] })),
        listPullRequestBlockingChecks: vi.fn(() => Effect.succeed({ ok: true as const, checks: [] })),
        issueHasReaction: vi.fn(() => Effect.succeed({ ok: true as const, hasReaction: false })),
      },
    }
    expect(() => makeApprovalOwner({ ...base, coalesceDelayMs: -1 })).toThrow('Invalid approval coalesceDelayMs')
    expect(() => makeApprovalOwner({ ...base, coalesceDelayMs: 60_001 })).toThrow('Invalid approval coalesceDelayMs')
    expect(() => makeApprovalOwner({ ...base, coalesceDelayMs: 1.5 })).toThrow('Invalid approval coalesceDelayMs')
  })
})
