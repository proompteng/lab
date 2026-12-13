import { Webhooks } from '@octokit/webhooks'
import * as restate from '@restatedev/restate-sdk'
import { describe, expect, it } from 'vitest'
import {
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
    github: { token: 'test-token', ackReaction: '+1', apiBaseUrl: github.origin, userAgent: 'froussard-unit-test' },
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

  const runHandler = async (
    method: 'approve' | 'reconcile',
    key: string,
    payload: unknown,
    idempotencyKey?: string,
    maxAttempts = 1,
  ) => {
    const invocationId = `inv_${nextInvocation++}`
    const journal = { gets: new Map<number, unknown>(), runs: new Map<string, unknown>() }
    let state = kv.get(key)
    if (!state) {
      state = new Map<string, unknown>()
      kv.set(key, state)
    }
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let getIndex = 0
      const stagedWrites = new Map<string, unknown>()
      const stagedSends: ScheduledSend[] = []
      const ctx = {
        key,
        get: async (name: string) => {
          const index = getIndex++
          if (journal.gets.has(index)) return journal.gets.get(index) ?? null
          const value = stagedWrites.has(name) ? stagedWrites.get(name) : state.get(name)
          const snapshot = value === undefined ? null : structuredClone(value)
          journal.gets.set(index, snapshot)
          return snapshot
        },
        set: (name: string, value: unknown) => stagedWrites.set(name, structuredClone(value)),
        clear: (name: string) => stagedWrites.set(name, undefined),
        run: async <T>(name: string, action: () => Promise<T> | T) => {
          if (journal.runs.has(name)) return structuredClone(journal.runs.get(name)) as T
          const result = await action()
          journal.runs.set(name, structuredClone(result))
          return result
        },
        genericSend: (send: ScheduledSend) => {
          stagedSends.push(send)
          return { invocationId: Promise.resolve(`inv_send_${sends.length}` as restate.InvocationId) }
        },
        request: () => ({ id: invocationId as restate.InvocationId, idempotencyKey }),
      } as unknown as restate.ObjectContext<ApprovalObjectState>
      try {
        const result = await handlers[method](ctx, payload)
        for (const [name, value] of stagedWrites) {
          if (value === undefined) state.delete(name)
          else state.set(name, value)
        }
        sends.push(...stagedSends)
        return result
      } catch (error) {
        if (error instanceof restate.TerminalError || attempt === maxAttempts) throw error
      }
    }
    throw new Error('Exhausted attempts')
  }

  const sign = async (command: ApprovalCommand, secretOverride?: string): Promise<SignedApprovalCommand> => ({
    ...command,
    signature: await (secretOverride ? new Webhooks({ secret: secretOverride }) : webhooks).sign(
      approvalSignaturePayload(command),
    ),
  })

  return {
    github,
    kv,
    sends,
    sign,
    approve: (command: SignedApprovalCommand, key = approvalObjectKey(command)) =>
      runHandler('approve', key, command, command.deliveryId),
    reconcile: (key: string, payload: unknown, idempotencyKey?: string) =>
      runHandler('reconcile', key, payload, idempotencyKey),
    drainNext: (maxAttempts = 1) => {
      const next = sends.shift()
      if (!next) return Promise.resolve(null)
      return runHandler('reconcile', next.key ?? '', next.parameter, next.idempotencyKey, maxAttempts)
    },
    stop: () => github.stop(),
  }
}

describe('makeApprovalOwner unit invariants', () => {
  it('coalesces bursts with a URL-safe reconcileKey, retains the last signed event, and cuts GitHub reads', async () => {
    const harness = await createOwnerHarness({ coalesceDelayMs: 5_000 })
    try {
      harness.github.state.ci = 'failure'
      const first = await harness.approve(
        await harness.sign({ repositoryFullName: 'proompteng/lab', pullNumber: 17147, deliveryId: 'fail-1' }),
      )
      const reconcileKey = (first as { reconcileKey: string }).reconcileKey
      expect(first).toEqual({ status: 'SCHEDULED', deliveryId: 'fail-1', reconcileKey })
      expect(reconcileKey).toMatch(/^reconcile-[A-Za-z0-9_-]+$/)
      expect(encodeURIComponent(reconcileKey)).toBe(reconcileKey)

      for (let i = 2; i <= 32; i++) {
        const coalesced = await harness.approve(
          await harness.sign({ repositoryFullName: 'proompteng/lab', pullNumber: 17147, deliveryId: `fail-${i}` }),
        )
        expect(coalesced).toEqual({ status: 'COALESCED', deliveryId: `fail-${i}`, reconcileKey })
      }
      expect(harness.sends).toEqual([
        expect.objectContaining({
          service: approvalServiceName,
          method: 'reconcile',
          key: 'proompteng/lab#17147',
          delay: { milliseconds: 5_000 },
          idempotencyKey: reconcileKey,
        }),
      ])
      expect(harness.kv.get('proompteng/lab#17147')?.get('pending')).toMatchObject({
        reconcileKey,
        command: { deliveryId: 'fail-32' },
      })
      expect(harness.github.state.requestCount).toBe(0)

      expect(await harness.drainNext()).toEqual({ status: 'NOT_READY' })
      expect(harness.github.state.requestCount).toBe(3)
      expect(harness.github.state.restRequestCount).toBe(2)

      harness.github.state.head = 'b'.repeat(40)
      harness.github.state.ci = 'success'
      await harness.approve(
        await harness.sign({ repositoryFullName: 'proompteng/lab', pullNumber: 17147, deliveryId: 'pass-1' }),
      )
      expect(await harness.drainNext()).toMatchObject({ status: 'APPROVED', reviewId: 1 })
      expect(harness.github.state.requestCount).toBe(25)
      expect(harness.github.state.restRequestCount).toBe(22)

      // Post-approval burst uses the 2-REST-read live checkpoint check, while dismissal triggers full reapproval.
      for (let i = 1; i <= 12; i++) {
        await harness.approve(
          await harness.sign({ repositoryFullName: 'proompteng/lab', pullNumber: 17147, deliveryId: `post-${i}` }),
        )
      }
      expect(await harness.drainNext()).toMatchObject({ status: 'APPROVED', reviewId: 1 })
      expect(harness.github.state.requestCount).toBe(27)
      expect(harness.github.state.restRequestCount).toBe(24)

      const review = harness.github.state.reviews.get(1)
      if (!review) throw new Error('Expected review 1')
      review.state = 'DISMISSED'
      await harness.approve(
        await harness.sign({ repositoryFullName: 'proompteng/lab', pullNumber: 17147, deliveryId: 'dismissed-1' }),
      )
      expect(await harness.drainNext()).toMatchObject({ status: 'APPROVED', reviewId: 2 })
      expect(harness.github.state.approvalPosts).toBe(2)
    } finally {
      await harness.stop()
    }
  })

  it('recovers from retryable read failures, rotated-secret pending state, and rejects forged or stale reconciles', async () => {
    const harness = await createOwnerHarness({ webhookSecret: 'new-secret', coalesceDelayMs: 1_000 })
    try {
      const stale = await harness.sign(
        { repositoryFullName: 'proompteng/lab', pullNumber: 88, deliveryId: 'old-secret' },
        'old-secret',
      )
      harness.kv.set(
        'proompteng/lab#88',
        new Map<string, unknown>([['pending', { command: stale, reconcileKey: 'reconcile-stale' }]]),
      )

      const valid = await harness.sign({
        repositoryFullName: 'proompteng/lab',
        pullNumber: 88,
        deliveryId: 'new-secret',
      })
      const riskSig = await new Webhooks({ secret: 'new-secret' }).sign(riskSignaturePayload(valid))
      await expect(harness.approve({ ...valid, signature: riskSig })).rejects.toThrow(
        'Approval command authentication failed',
      )
      await expect(harness.reconcile('proompteng/lab#88', { ...valid, signature: riskSig })).rejects.toThrow(
        'Approval command authentication failed',
      )
      expect(await harness.reconcile('proompteng/lab#88', valid, 'reconcile-stale')).toEqual({ status: 'NOOP' })
      expect(harness.github.state.requestCount).toBe(0)

      expect(await harness.approve(valid)).toMatchObject({ status: 'SCHEDULED', deliveryId: 'new-secret' })
      expect(await harness.reconcile('proompteng/lab#88', valid, 'reconcile-mismatch')).toEqual({ status: 'NOOP' })
      expect(harness.github.state.requestCount).toBe(0)

      harness.github.state.failNextPullStatus = 503
      expect(await harness.drainNext(3)).toMatchObject({ status: 'APPROVED', reviewId: 1 })
      expect(harness.github.state.approvalPosts).toBe(1)
    } finally {
      await harness.stop()
    }
  })

  it('validates coalesceDelayMs bounds', () => {
    const base = {
      github: { token: 't', ackReaction: '+1', apiBaseUrl: 'http://127.0.0.1', userAgent: 'test' },
      webhookSecret: 'secret',
    }
    expect(() => makeApprovalOwner({ ...base, coalesceDelayMs: -1 })).toThrow('Invalid approval coalesceDelayMs')
    expect(() => makeApprovalOwner({ ...base, coalesceDelayMs: 60_001 })).toThrow('Invalid approval coalesceDelayMs')
    expect(() => makeApprovalOwner({ ...base, coalesceDelayMs: 1.5 })).toThrow('Invalid approval coalesceDelayMs')
  })
})
