import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as restate from '@restatedev/restate-sdk'
import { describe, expect, test } from 'bun:test'

import {
  baynDailySleevesName,
  makeBaynDailySleeves,
  makeBaynDailySleevesHandlers,
  nextWeekdayEveningRunMs,
  type DailySleevesRuntime,
  type SleeveReceiptRecord,
} from '@/tools/multi-account-daily-sleeves/restate-daily-sleeves'

const createMockContext = (nowMs: number, initial: Record<string, unknown> = {}) => {
  const state = new Map<string, unknown>(Object.entries(initial))
  const sends: unknown[] = []
  const runCalls: { readonly name: string; readonly maxRetryAttempts: number | undefined }[] = []
  const controller = new AbortController()
  const ctx = {
    key: 'daily',
    get: async <T>(name: string) => (state.has(name) ? (state.get(name) as T) : null),
    set: (name: string, value: unknown) => {
      state.set(name, value)
    },
    date: {
      now: async () => nowMs,
    },
    request: () => ({ attemptCompletedSignal: controller.signal }),
    run: async <T>(name: string, action: () => Promise<T>, options?: { readonly maxRetryAttempts?: number }) => {
      runCalls.push({ name, maxRetryAttempts: options?.maxRetryAttempts })
      return action()
    },
    genericSend: (call: unknown) => {
      sends.push(call)
    },
  }
  return { ctx, state, sends, runCalls }
}

const mockReceipt = (executionSession: string, blocked: string | null, orders: number) => ({
  executionSession,
  plan: { blocked, orders: Array.from({ length: orders }, (_, i) => ({ symbol: `ETF${i}` })) },
})

describe('nextWeekdayEveningRunMs', () => {
  test('schedules Monday 20:20 EST on Sunday evening in winter (EST = UTC-5)', () => {
    // Sunday 2026-11-29 20:15 PST = 2026-11-30T04:15:00Z (Sunday 23:15 EST) -> Monday 2026-11-30 20:20 EST = 2026-12-01T01:20:00Z
    const now = Date.parse('2026-11-30T04:15:00Z')
    const next = nextWeekdayEveningRunMs(now)
    expect(next.scheduledFor).toBe('2026-12-01T01:20:00.000Z')
    expect(next.delayMs).toBe(Date.parse('2026-12-01T01:20:00.000Z') - now)
  })

  test('skips weekend from Friday after 20:20 EST to Monday 20:20 EST', () => {
    // Friday 2026-12-04 20:21 EST = 2026-12-05T01:21:00Z -> Monday 2026-12-07 20:20 EST = 2026-12-08T01:20:00Z
    const now = Date.parse('2026-12-05T01:21:00Z')
    const next = nextWeekdayEveningRunMs(now)
    expect(next.scheduledFor).toBe('2026-12-08T01:20:00.000Z')
  })

  test('handles EDT (UTC-4) accurately in summer', () => {
    // Monday 2026-07-06 16:00 EDT = 2026-07-06T20:00:00Z -> Monday 2026-07-06 20:20 EDT = 2026-07-07T00:20:00Z
    const now = Date.parse('2026-07-06T20:00:00Z')
    const next = nextWeekdayEveningRunMs(now)
    expect(next.scheduledFor).toBe('2026-07-07T00:20:00.000Z')
  })
})

describe('BaynDailySleeves virtual object', () => {
  test('isolates per-sleeve failures, uses maxRetryAttempts=0 on paper-submit, and preserves clean baseline', async () => {
    const cleanCore: SleeveReceiptRecord = {
      ok: true,
      ranAt: '2026-11-30T04:20:00.000Z',
      receipt: mockReceipt('2026-11-30', null, 0),
    }
    const dirtyCore: SleeveReceiptRecord = {
      ok: true,
      ranAt: '2026-11-30T04:25:00.000Z',
      receipt: mockReceipt('2026-11-30', 'Outstanding account orders', 0),
    }
    const runtime: DailySleevesRuntime = {
      runCore: async () => dirtyCore,
      runCanary: async (bootstrap) => ({
        ok: false,
        ranAt: '2026-11-30T04:25:01.000Z',
        error: `canary failed (bootstrap=${bootstrap})`,
        journal: ['{"outcome":"dispatching"}'],
      }),
      runV3: async (bootstrap) => ({
        ok: true,
        ranAt: '2026-11-30T04:25:02.000Z',
        receipt: mockReceipt('2026-11-30', null, bootstrap ? 6 : 0),
        journal: ['{"outcome":"acknowledged"}'],
      }),
      runScorecard: async (receipts) => ({
        ok: true,
        ranAt: '2026-11-30T04:25:03.000Z',
        scorecard: { receivedCore: receipts.core, receivedV3: receipts.v3 },
      }),
    }
    expect(makeBaynDailySleeves(runtime).name).toBe(baynDailySleevesName)
    const handlers = makeBaynDailySleevesHandlers(runtime)
    const { ctx, runCalls } = createMockContext(Date.parse('2026-11-30T04:25:04.000Z'), {
      latestCore: cleanCore,
    })

    const result = await handlers.runSession(ctx as unknown as restate.ObjectContext, { bootstrapEmptyBook: true })
    expect(result.core).toEqual(cleanCore)
    expect(result.canary.ok).toBe(false)
    expect(result.v3.ok).toBe(true)
    expect(runCalls).toEqual([
      { name: 'macro-core-shadow', maxRetryAttempts: 1 },
      { name: 'macro-canary-paper-submit', maxRetryAttempts: 0 },
      { name: 'macro-v3-paper-submit', maxRetryAttempts: 0 },
      { name: 'daily-scorecard', maxRetryAttempts: 1 },
    ])

    const status = await handlers.status(ctx as unknown as restate.ObjectSharedContext)
    expect(status.latestCore).toEqual(cleanCore)
    expect(status.latestV3?.ok).toBe(true)
  })

  test('ensureScheduled is idempotent and arms Restate delayed self-send', async () => {
    const runtime: DailySleevesRuntime = {
      runCore: async () => ({ ok: true, ranAt: '2026-11-30T04:20:00.000Z' }),
      runCanary: async () => ({ ok: true, ranAt: '2026-11-30T04:20:00.000Z' }),
      runV3: async () => ({ ok: true, ranAt: '2026-11-30T04:20:00.000Z' }),
      runScorecard: async () => ({ ok: true, ranAt: '2026-11-30T04:20:00.000Z' }),
    }
    const handlers = makeBaynDailySleevesHandlers(runtime)
    const { ctx, sends } = createMockContext(Date.parse('2026-11-30T04:15:00.000Z'))

    const first = await handlers.ensureScheduled(ctx as unknown as restate.ObjectContext)
    expect(first.alreadyArmed).toBe(false)
    expect(first.scheduledFor).toBe('2026-12-01T01:20:00.000Z')
    expect(sends).toHaveLength(1)
    expect(sends[0]).toMatchObject({
      service: baynDailySleevesName,
      method: 'runScheduled',
      key: 'daily',
      idempotencyKey: 'daily-sleeves-daily-2026-12-01T01:20:00.000Z',
    })

    const second = await handlers.ensureScheduled(ctx as unknown as restate.ObjectContext)
    expect(second.alreadyArmed).toBe(true)
    expect(sends).toHaveLength(1)
  })
})

test('bundled restate-daily-sleeves-server compiles cleanly without imported CLI import.meta.main side effects', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bayn-restate-daily-sleeves-bundle-'))
  try {
    const baynRoot = fileURLToPath(new URL('../..', import.meta.url))
    const built = Bun.spawnSync(
      [
        'bun',
        '--cwd',
        baynRoot,
        'build',
        'tools/multi-account-daily-sleeves/restate-daily-sleeves-server.ts',
        '--target=node',
        '--external',
        'tigerbeetle-node',
        '--external',
        '@platformatic/kafka',
        '--entry-naming',
        '[name].js',
        '--outdir',
        dir,
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    )
    expect(built.exitCode).toBe(0)
    const bundle = readFileSync(join(dir, 'restate-daily-sleeves-server.js'), 'utf8')
    expect(bundle).not.toContain('Macro ETF core receipt written')
    expect(bundle).not.toContain('Macro canary receipt written')
    expect(bundle).not.toContain('Macro V3 receipt written')
    expect(bundle).not.toContain('run-equity-ktranche-shadow.ts')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
