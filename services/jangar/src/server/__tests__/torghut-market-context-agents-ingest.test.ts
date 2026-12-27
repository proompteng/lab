import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type InsertTracker = {
  tableCalls: string[]
  valueCalls: Array<{
    table: string
    values: unknown
  }>
  conflictWhereCalls: Array<{
    table: string
    args: unknown[]
  }>
  conflictUpdateCalls: Array<{ table: string; values: unknown }>
  db: {
    insertInto: (table: string) => unknown
    selectFrom: (table: string) => unknown
  }
}

const buildInsertTracker = (returnedRunIdentity?: { symbol: string; domain: string }): InsertTracker => {
  const tableCalls: string[] = []
  const valueCalls: Array<{
    table: string
    values: unknown
  }> = []
  const conflictWhereCalls: Array<{
    table: string
    args: unknown[]
  }> = []
  const conflictUpdateCalls: Array<{ table: string; values: unknown }> = []
  const db = {
    selectFrom: () => {
      const chain = {
        select: () => chain,
        where: () => chain,
        executeTakeFirst: async () => undefined,
      }
      return chain
    },
    insertInto: (table: string) => {
      tableCalls.push(table)
      let insertedValues: unknown
      const chain = {
        values: (values: unknown) => {
          insertedValues = values
          valueCalls.push({ table, values })
          return chain
        },
        onConflict: (callback: unknown) => {
          if (typeof callback === 'function') {
            let whereArgs: unknown[] | null = null
            const updateBuilder: { where: (...args: unknown[]) => unknown } = {
              where: (...args: unknown[]) => {
                whereArgs = args
                return updateBuilder
              },
            }
            const conflictBuilder: {
              columns: (columns: unknown) => unknown
              doUpdateSet: (values: unknown) => unknown
            } = {
              columns: () => conflictBuilder,
              doUpdateSet: (values: unknown) => {
                conflictUpdateCalls.push({ table, values })
                return updateBuilder
              },
            }
            ;(callback as (builder: unknown) => unknown)(conflictBuilder)
            if (whereArgs) conflictWhereCalls.push({ table, args: whereArgs })
          }
          return chain
        },
        returning: () => chain,
        execute: async () => undefined,
        executeTakeFirstOrThrow: async () => {
          if (table !== 'torghut_market_context_runs') throw new Error(`unexpected returning table ${table}`)
          const values = insertedValues as { symbol?: string; domain?: string }
          return returnedRunIdentity ?? { symbol: values.symbol, domain: values.domain }
        },
      }
      return chain
    },
  }
  return { tableCalls, valueCalls, conflictWhereCalls, conflictUpdateCalls, db }
}

describe('ingestMarketContextProviderResult', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  afterEach(() => {
    vi.doUnmock('~/server/torghut-market-context-run-identity')
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it('rejects retired fundamentals provider payloads', async () => {
    const tracker = buildInsertTracker()

    vi.doMock('~/server/db', () => ({
      getDb: () => tracker.db,
    }))
    vi.doMock('~/server/kysely-migrations', () => ({
      ensureMigrations: async () => undefined,
    }))
    vi.doMock('~/server/torghut-market-context', () => ({
      clearMarketContextCache: vi.fn(),
    }))

    const { ingestMarketContextProviderResult } = await import('../torghut-market-context-agents')

    await expect(
      ingestMarketContextProviderResult({
        symbol: 'AAPL',
        domain: 'fundamentals',
        runStatus: 'succeeded',
        payload: { peRatio: 21.4 },
      }),
    ).rejects.toThrow('domain must be news; fundamentals market-context runs are retired')
    expect(tracker.tableCalls).toEqual([])
  })

  it('does not overwrite snapshots when runStatus is failed', async () => {
    const tracker = buildInsertTracker()
    const clearMarketContextCache = vi.fn()

    vi.doMock('~/server/db', () => ({
      getDb: () => tracker.db,
    }))
    vi.doMock('~/server/kysely-migrations', () => ({
      ensureMigrations: async () => undefined,
    }))
    vi.doMock('~/server/torghut-market-context', () => ({
      clearMarketContextCache,
    }))

    const { ingestMarketContextProviderResult } = await import('../torghut-market-context-agents')
    await ingestMarketContextProviderResult({
      symbol: 'AAPL',
      domain: 'news',
      runStatus: 'failed',
      error: 'upstream timeout',
    })

    expect(tracker.tableCalls).toEqual(['torghut_market_context_runs', 'torghut_market_context_run_events'])
    expect(tracker.tableCalls).not.toContain('torghut_market_context_dispatch_state')
    expect(clearMarketContextCache).not.toHaveBeenCalled()
  })

  it('does not overwrite snapshots when runStatus is missing or unknown', async () => {
    const missingStatusTracker = buildInsertTracker()
    const unknownStatusTracker = buildInsertTracker()
    const clearMarketContextCache = vi.fn()

    vi.doMock('~/server/db', () => ({
      getDb: vi.fn().mockReturnValueOnce(missingStatusTracker.db).mockReturnValueOnce(unknownStatusTracker.db),
    }))
    vi.doMock('~/server/kysely-migrations', () => ({
      ensureMigrations: async () => undefined,
    }))
    vi.doMock('~/server/torghut-market-context', () => ({
      clearMarketContextCache,
    }))

    const { ingestMarketContextProviderResult } = await import('../torghut-market-context-agents')

    await ingestMarketContextProviderResult({
      symbol: 'AAPL',
      domain: 'news',
      payload: { peRatio: 21.4 },
    })
    await ingestMarketContextProviderResult({
      symbol: 'AAPL',
      domain: 'news',
      runStatus: 'cancelled',
      payload: { peRatio: 22.1 },
    })

    expect(missingStatusTracker.tableCalls).toEqual([
      'torghut_market_context_runs',
      'torghut_market_context_run_events',
    ])
    expect(unknownStatusTracker.tableCalls).toEqual([
      'torghut_market_context_runs',
      'torghut_market_context_run_events',
    ])
    expect(missingStatusTracker.tableCalls).not.toContain('torghut_market_context_dispatch_state')
    expect(unknownStatusTracker.tableCalls).not.toContain('torghut_market_context_dispatch_state')
    expect(clearMarketContextCache).not.toHaveBeenCalled()
  })

  it('persists snapshots when runStatus is succeeded', async () => {
    const tracker = buildInsertTracker()
    const clearMarketContextCache = vi.fn()

    vi.doMock('~/server/db', () => ({
      getDb: () => tracker.db,
    }))
    vi.doMock('~/server/kysely-migrations', () => ({
      ensureMigrations: async () => undefined,
    }))
    vi.doMock('~/server/torghut-market-context', () => ({
      clearMarketContextCache,
    }))

    const { ingestMarketContextProviderResult } = await import('../torghut-market-context-agents')
    await ingestMarketContextProviderResult({
      symbol: 'AAPL',
      domain: 'news',
      runStatus: 'succeeded',
      sourceCount: 3,
      qualityScore: 0.7,
      payload: { peRatio: 21.4 },
      citations: [{ source: 'sec', publishedAt: '2026-02-26T12:00:00Z', url: null }],
      riskFlags: [],
    })

    expect(tracker.tableCalls).toEqual([
      'torghut_market_context_runs',
      'torghut_market_context_snapshots',
      'torghut_market_context_run_events',
    ])
    expect(tracker.tableCalls).not.toContain('torghut_market_context_dispatch_state')
    const snapshotValues = tracker.valueCalls.find(
      (entry) => entry.table === 'torghut_market_context_snapshots',
    )?.values
    expect(snapshotValues).toBeTruthy()
    expect(Array.isArray((snapshotValues as { citations?: unknown })?.citations)).toBe(false)
    expect(clearMarketContextCache).toHaveBeenCalledOnce()
  })

  it('preserves existing run identity during finalize conflicts', async () => {
    const tracker = buildInsertTracker()

    vi.doMock('~/server/db', () => ({ getDb: () => tracker.db }))
    vi.doMock('~/server/kysely-migrations', () => ({ ensureMigrations: async () => undefined }))
    vi.doMock('~/server/torghut-market-context', () => ({ clearMarketContextCache: vi.fn() }))

    const { ingestMarketContextProviderResult } = await import('../torghut-market-context-agents')
    await ingestMarketContextProviderResult({
      requestId: 'existing-run-1',
      symbol: 'AAPL',
      domain: 'news',
      runStatus: 'failed',
    })

    const runUpdate = tracker.conflictUpdateCalls.find((call) => call.table === 'torghut_market_context_runs')
    expect(runUpdate?.values).not.toHaveProperty('symbol')
    expect(runUpdate?.values).not.toHaveProperty('domain')
  })

  it('rejects an existing requestId identity mismatch before any write', async () => {
    const tracker = buildInsertTracker()
    const validateMarketContextIngestRunIdentity = vi.fn().mockRejectedValue(new Error('run identity mismatch'))

    vi.doMock('~/server/db', () => ({ getDb: () => tracker.db }))
    vi.doMock('~/server/kysely-migrations', () => ({ ensureMigrations: async () => undefined }))
    vi.doMock('~/server/torghut-market-context', () => ({ clearMarketContextCache: vi.fn() }))
    vi.doMock('~/server/torghut-market-context-run-identity', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../torghut-market-context-run-identity')>()),
      validateMarketContextIngestRunIdentity,
    }))

    const { ingestMarketContextProviderResult } = await import('../torghut-market-context-agents')
    await expect(
      ingestMarketContextProviderResult({
        requestId: 'existing-run-1',
        symbol: 'AAPL',
        domain: 'news',
        runStatus: 'succeeded',
        payload: { summary: 'must not persist' },
      }),
    ).rejects.toThrow('run identity mismatch')

    expect(validateMarketContextIngestRunIdentity).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: 'existing-run-1', symbol: 'AAPL', domain: 'news', batch: false }),
    )
    expect(tracker.tableCalls).toEqual([])
  })

  it('reserves request identity before writing a successful snapshot', async () => {
    const tracker = buildInsertTracker({ symbol: 'MSFT', domain: 'news' })

    vi.doMock('~/server/db', () => ({ getDb: () => tracker.db }))
    vi.doMock('~/server/kysely-migrations', () => ({ ensureMigrations: async () => undefined }))
    vi.doMock('~/server/torghut-market-context', () => ({ clearMarketContextCache: vi.fn() }))

    const { ingestMarketContextProviderResult } = await import('../torghut-market-context-agents')
    await expect(
      ingestMarketContextProviderResult({
        requestId: 'racing-run-1',
        symbol: 'AAPL',
        domain: 'news',
        runStatus: 'succeeded',
        payload: { summary: 'must not persist' },
      }),
    ).rejects.toThrow('run identity mismatch for requestId racing-run-1: expected MSFT/news, received AAPL/news')

    expect(tracker.tableCalls).toEqual(['torghut_market_context_runs'])
  })

  it('guards snapshot upsert against older as_of values', async () => {
    const tracker = buildInsertTracker()
    const clearMarketContextCache = vi.fn()

    vi.doMock('~/server/db', () => ({
      getDb: () => tracker.db,
    }))
    vi.doMock('~/server/kysely-migrations', () => ({
      ensureMigrations: async () => undefined,
    }))
    vi.doMock('~/server/torghut-market-context', () => ({
      clearMarketContextCache,
    }))

    const { ingestMarketContextProviderResult } = await import('../torghut-market-context-agents')
    await ingestMarketContextProviderResult({
      symbol: 'AAPL',
      domain: 'news',
      runStatus: 'succeeded',
      asOfUtc: '2026-02-26T12:00:00.000Z',
      payload: { peRatio: 21.4 },
    })

    expect(tracker.conflictWhereCalls).toContainEqual({
      table: 'torghut_market_context_snapshots',
      args: ['torghut_market_context_snapshots.as_of', '<=', new Date('2026-02-26T12:00:00.000Z')],
    })
  })

  it('accepts batch ingest payloads and persists each symbol atomically', async () => {
    const tracker = buildInsertTracker()
    const clearMarketContextCache = vi.fn()

    vi.doMock('~/server/db', () => ({
      getDb: () => tracker.db,
    }))
    vi.doMock('~/server/kysely-migrations', () => ({
      ensureMigrations: async () => undefined,
    }))
    vi.doMock('~/server/torghut-market-context', () => ({
      clearMarketContextCache,
    }))

    vi.stubEnv('JANGAR_MARKET_CONTEXT_BATCH_REQUIRE_OPEN_SESSION', 'false')

    const { ingestMarketContextProviderResult } = await import('../torghut-market-context-agents')
    const result = await ingestMarketContextProviderResult({
      domain: 'news',
      runStatus: 'partial',
      requestId: 'batch-req-1',
      items: [
        {
          symbol: 'AAPL',
          asOfUtc: '2026-02-26T12:00:00.000Z',
          sourceCount: 3,
          qualityScore: 0.8,
          payload: { summary: 'ok' },
          citations: [{ source: 'wire', publishedAt: '2026-02-26T11:30:00.000Z', url: null }],
          riskFlags: [],
        },
        {
          symbol: 'NVDA',
          asOfUtc: '2026-02-26T12:00:00.000Z',
          sourceCount: 2,
          qualityScore: 0.5,
          payload: { summary: 'failed' },
          citations: [],
          riskFlags: ['news_gap'],
          error: 'provider_timeout',
        },
      ],
    })

    expect(result).toMatchObject({
      ok: true,
      domain: 'news',
      runStatus: 'partial',
      batch: {
        processedSymbols: 2,
        updatedSymbols: 1,
        failedSymbols: 1,
      },
    })
    expect(tracker.tableCalls.filter((table) => table === 'torghut_market_context_snapshots')).toHaveLength(1)
    expect(tracker.tableCalls).not.toContain('torghut_market_context_dispatch_state')
    expect(tracker.tableCalls).toContain('torghut_market_context_runs')
    expect(tracker.tableCalls).toContain('torghut_market_context_run_events')
    expect(clearMarketContextCache).toHaveBeenCalledOnce()
  })

  it('rejects batch payloads when items is an empty array', async () => {
    const tracker = buildInsertTracker()

    vi.doMock('~/server/db', () => ({
      getDb: () => tracker.db,
    }))
    vi.doMock('~/server/kysely-migrations', () => ({
      ensureMigrations: async () => undefined,
    }))
    vi.doMock('~/server/torghut-market-context', () => ({
      clearMarketContextCache: vi.fn(),
    }))

    const { ingestMarketContextProviderResult } = await import('../torghut-market-context-agents')

    await expect(
      ingestMarketContextProviderResult({
        domain: 'news',
        runStatus: 'succeeded',
        items: [],
      }),
    ).rejects.toThrow('items must contain at least one symbol entry')
  })

  it('rejects batch payload items without a valid asOf timestamp', async () => {
    const tracker = buildInsertTracker()

    vi.doMock('~/server/db', () => ({
      getDb: () => tracker.db,
    }))
    vi.doMock('~/server/kysely-migrations', () => ({
      ensureMigrations: async () => undefined,
    }))
    vi.doMock('~/server/torghut-market-context', () => ({
      clearMarketContextCache: vi.fn(),
    }))

    const { ingestMarketContextProviderResult } = await import('../torghut-market-context-agents')

    await expect(
      ingestMarketContextProviderResult({
        domain: 'news',
        runStatus: 'succeeded',
        items: [
          {
            symbol: 'AAPL',
            sourceCount: 1,
            qualityScore: 0.8,
            payload: { summary: 'ok' },
          },
        ],
      }),
    ).rejects.toThrow('items[0].asOfUtc is required and must be a valid timestamp')
  })

  it('rejects batch payload items with invalid sourceCount or qualityScore', async () => {
    const tracker = buildInsertTracker()

    vi.doMock('~/server/db', () => ({
      getDb: () => tracker.db,
    }))
    vi.doMock('~/server/kysely-migrations', () => ({
      ensureMigrations: async () => undefined,
    }))
    vi.doMock('~/server/torghut-market-context', () => ({
      clearMarketContextCache: vi.fn(),
    }))

    const { ingestMarketContextProviderResult } = await import('../torghut-market-context-agents')

    await expect(
      ingestMarketContextProviderResult({
        domain: 'news',
        runStatus: 'succeeded',
        items: [
          {
            symbol: 'AAPL',
            asOfUtc: '2026-02-26T12:00:00.000Z',
            sourceCount: 1.5,
            qualityScore: 0.8,
            payload: { summary: 'ok' },
          },
        ],
      }),
    ).rejects.toThrow('items[0].sourceCount must be a non-negative integer')

    await expect(
      ingestMarketContextProviderResult({
        domain: 'news',
        runStatus: 'succeeded',
        items: [
          {
            symbol: 'AAPL',
            asOfUtc: '2026-02-26T12:00:00.000Z',
            sourceCount: 1,
            qualityScore: 1.2,
            payload: { summary: 'ok' },
          },
        ],
      }),
    ).rejects.toThrow('items[0].qualityScore must be a number between 0 and 1')
  })

  it('rejects batch payload items with malformed payload, citations, or riskFlags', async () => {
    const tracker = buildInsertTracker()

    vi.doMock('~/server/db', () => ({
      getDb: () => tracker.db,
    }))
    vi.doMock('~/server/kysely-migrations', () => ({
      ensureMigrations: async () => undefined,
    }))
    vi.doMock('~/server/torghut-market-context', () => ({
      clearMarketContextCache: vi.fn(),
    }))

    const { ingestMarketContextProviderResult } = await import('../torghut-market-context-agents')

    await expect(
      ingestMarketContextProviderResult({
        domain: 'news',
        runStatus: 'succeeded',
        items: [
          {
            symbol: 'AAPL',
            asOfUtc: '2026-02-26T12:00:00.000Z',
            sourceCount: 1,
            qualityScore: 0.8,
            payload: 'invalid',
          },
        ],
      }),
    ).rejects.toThrow('items[0].payload must be an object')

    await expect(
      ingestMarketContextProviderResult({
        domain: 'news',
        runStatus: 'succeeded',
        items: [
          {
            symbol: 'AAPL',
            asOfUtc: '2026-02-26T12:00:00.000Z',
            sourceCount: 1,
            qualityScore: 0.8,
            payload: { summary: 'ok' },
            citations: [{ source: 'wire', publishedAt: 'invalid-date' }],
          },
        ],
      }),
    ).rejects.toThrow('items[0].citations[0].publishedAt must be a valid timestamp')

    await expect(
      ingestMarketContextProviderResult({
        domain: 'news',
        runStatus: 'succeeded',
        items: [
          {
            symbol: 'AAPL',
            asOfUtc: '2026-02-26T12:00:00.000Z',
            sourceCount: 1,
            qualityScore: 0.8,
            payload: { summary: 'ok' },
            riskFlags: ['ok', ''],
          },
        ],
      }),
    ).rejects.toThrow('items[0].riskFlags[1] must be a non-empty string')
  })

  it.each(['false', 'true'])(
    'blocks batches with no active session source even with retirement set to %s',
    async (retired) => {
      const tracker = buildInsertTracker()
      const clearMarketContextCache = vi.fn()
      const recordBatchRun = vi.fn()
      const recordBatchRunDurationMs = vi.fn()
      const recordBatchRunSymbols = vi.fn()

      vi.doMock('~/server/db', () => ({
        getDb: () => tracker.db,
      }))
      vi.doMock('~/server/kysely-migrations', () => ({
        ensureMigrations: async () => undefined,
      }))
      vi.doMock('~/server/torghut-market-context', () => ({
        clearMarketContextCache,
      }))
      vi.doMock('~/server/metrics', () => ({
        recordTorghutMarketContextBatchFreshnessLagSeconds: vi.fn(),
        recordTorghutMarketContextBatchRun: recordBatchRun,
        recordTorghutMarketContextBatchRunDurationMs: recordBatchRunDurationMs,
        recordTorghutMarketContextBatchRunSymbols: recordBatchRunSymbols,
      }))
      vi.stubEnv('JANGAR_TORGHUT_LEGACY_RETIRED', String(retired))
      vi.stubEnv('JANGAR_MARKET_CONTEXT_BATCH_TRADING_STATUS_URL', 'http://retired.invalid/trading/status')
      const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ market_session_open: true }) })
      vi.stubGlobal('fetch', fetch)
      const skipped = 'market_session_unavailable'

      const { ingestMarketContextProviderResult } = await import('../torghut-market-context-agents')
      const result = await ingestMarketContextProviderResult({
        domain: 'news',
        runStatus: 'succeeded',
        requestId: 'batch-closed-1',
        items: [
          {
            symbol: 'AAPL',
            asOfUtc: '2026-02-26T12:00:00.000Z',
            sourceCount: 0,
            qualityScore: 0,
            payload: { summary: 'noop' },
          },
        ],
      })

      expect(result).toMatchObject({
        ok: true,
        domain: 'news',
        requestId: 'batch-closed-1',
        skipped,
      })
      expect(tracker.tableCalls).toEqual(['torghut_market_context_runs', 'torghut_market_context_run_events'])
      expect(clearMarketContextCache).not.toHaveBeenCalled()
      expect(fetch).not.toHaveBeenCalled()
      expect(recordBatchRun).toHaveBeenCalledWith({
        domain: 'news',
        outcome: `skipped_${skipped}`,
      })
      expect(recordBatchRunDurationMs).toHaveBeenCalledOnce()
      expect(recordBatchRunSymbols).toHaveBeenCalledTimes(3)
    },
  )
})
