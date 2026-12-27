import { Effect } from 'effect'
import { describe, expect, it, vi } from 'vitest'

import { listPullRequestBlockingChecks } from '@/services/github/reviews'
import type { ListBlockingChecksOptions } from '@/services/github/types'

const createResponse = (body: unknown, init?: ResponseInit) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' }, ...init })

describe('listPullRequestBlockingChecks', () => {
  const baseOptions: Omit<ListBlockingChecksOptions, 'fetchImplementation'> = {
    repositoryFullName: 'proompteng/lab',
    headSha: 'abc123',
    token: 'test-token',
    apiBaseUrl: 'https://api.github.test',
    userAgent: 'test-agent',
  }

  const workflowRun = (
    suite: number,
    number: number,
    workflow = 10,
    event = 'pull_request',
    branch: string | null = 'codex/test',
  ) => ({
    check_suite_id: suite,
    run_number: number,
    workflow_id: workflow,
    event,
    head_branch: branch,
  })
  const checkRun = (suite: number, conclusion: string | null, status = 'completed') => ({
    name: 'Validate PR title',
    status,
    conclusion,
    check_suite: { id: suite },
  })
  const inspectChecks = (checks: ReturnType<typeof checkRun>[], workflows: ReturnType<typeof workflowRun>[]) =>
    Effect.runPromise(
      listPullRequestBlockingChecks({
        ...baseOptions,
        fetchImplementation: async (input) =>
          createResponse(
            input.includes('/check-runs')
              ? { check_runs: checks }
              : input.includes('/actions/runs?')
                ? { workflow_runs: workflows }
                : { statuses: [] },
          ),
      }),
    )

  it.each(['cancelled', 'failure', 'timed_out'])(
    'ignores superseded %s runs after a replacement passes',
    async (conclusion) => {
      expect(
        await inspectChecks([checkRun(2, 'success'), checkRun(1, conclusion)], [workflowRun(2, 2), workflowRun(1, 1)]),
      ).toEqual({ ok: true, checks: [] })
    },
  )

  it.each([
    ['in_progress', null],
    ['completed', 'failure'],
    ['completed', 'cancelled'],
  ])('retains the newest %s / %s check even when an older run passed', async (status, conclusion) => {
    expect(
      await inspectChecks(
        [checkRun(1, 'success'), checkRun(2, conclusion, status ?? 'completed')],
        [workflowRun(1, 1), workflowRun(2, 2)],
      ),
    ).toMatchObject({ ok: true, checks: [{ name: 'Validate PR title', conclusion: conclusion ?? status }] })
  })

  it.each([
    workflowRun(2, 2, 20),
    workflowRun(2, 2, 10, 'push'),
    { ...workflowRun(2, 2), head_branch: 'another-branch' },
  ])('does not supersede an identically named check in another workflow context', async (other) => {
    expect(
      await inspectChecks([checkRun(1, 'failure'), checkRun(2, 'success')], [workflowRun(1, 1), other]),
    ).toMatchObject({ ok: true, checks: [{ conclusion: 'failure' }] })
  })

  it('retains checks whose workflow identity cannot be established', async () => {
    expect(await inspectChecks([checkRun(1, 'cancelled'), checkRun(2, 'success')], [workflowRun(2, 2)])).toMatchObject({
      ok: true,
      checks: [{ conclusion: 'cancelled' }],
    })
  })

  it('retains checks when the workflow branch is unknown', async () => {
    expect(
      await inspectChecks(
        [checkRun(1, 'cancelled'), checkRun(2, 'success')],
        [workflowRun(1, 1, 10, 'pull_request', null), workflowRun(2, 2, 10, 'pull_request', null)],
      ),
    ).toMatchObject({ ok: true, checks: [{ conclusion: 'cancelled' }] })
  })

  it('collects all check and workflow pages before resolving superseded runs', async () => {
    const result = await Effect.runPromise(
      listPullRequestBlockingChecks({
        ...baseOptions,
        fetchImplementation: async (input) => {
          const url = new URL(String(input))
          const firstPage = url.searchParams.get('page') === '1'
          if (url.pathname.endsWith('/check-runs')) {
            return createResponse({
              check_runs: firstPage ? Array(100).fill(checkRun(1, 'cancelled')) : [checkRun(2, 'success')],
            })
          }
          if (url.pathname.endsWith('/actions/runs')) {
            return createResponse({
              workflow_runs: firstPage ? Array(100).fill(workflowRun(1, 1)) : [workflowRun(2, 2)],
            })
          }
          return createResponse({ statuses: [] })
        },
      }),
    )
    expect(result).toEqual({ ok: true, checks: [] })
  })

  it.each([403, 503])('fails closed when workflow metadata returns HTTP %s', async (status) => {
    const result = await Effect.runPromise(
      listPullRequestBlockingChecks({
        ...baseOptions,
        fetchImplementation: async (input) =>
          input.includes('/check-runs')
            ? createResponse({ check_runs: [checkRun(1, 'cancelled'), checkRun(2, 'success')] })
            : new Response('unavailable', { status }),
      }),
    )
    expect(result).toMatchObject({ ok: false, reason: 'http-error', status })
  })

  it('aggregates failures from check runs and commit statuses', async () => {
    const fetchStub = vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url.includes('/check-runs')) {
        const page = new URL(url).searchParams.get('page')
        if (page === '1') {
          return createResponse({
            check_runs: [
              {
                name: 'ci / unit',
                status: 'completed',
                conclusion: 'failure',
                details_url: 'https://ci.example.com/unit',
              },
            ],
          })
        }
        return createResponse({ check_runs: [] })
      }

      if (url.includes('/status?')) {
        return createResponse({
          statuses: [
            {
              context: 'lint',
              state: 'failure',
              target_url: 'https://ci.example.com/lint',
              description: 'Formatting failed',
            },
          ],
        })
      }

      throw new Error(`unexpected url: ${url}`)
    }) as unknown as ListBlockingChecksOptions['fetchImplementation']

    const result = await Effect.runPromise(
      listPullRequestBlockingChecks({
        ...baseOptions,
        fetchImplementation: fetchStub,
      }),
    )

    expect(result.ok).toBe(true)
    if (!result.ok) {
      return
    }

    const names = result.checks.map((check) => check.name).sort()
    expect(names).toEqual(['ci / unit', 'lint'])
    expect(result.checks.find((check) => check.name === 'ci / unit')?.url).toBe('https://ci.example.com/unit')
    expect(result.checks.find((check) => check.name === 'lint')?.details).toContain('Formatting failed')
  })

  it.each([
    ['queued', null, true],
    ['in_progress', null, true],
    ['completed', 'failure', true],
    ['completed', null, true],
    ['completed', 'success', false],
    ['completed', 'skipped', false],
    ['completed', 'neutral', false],
  ] as const)('treats %s / %s as blocking=%s', async (status, conclusion, blocked) => {
    const result = await Effect.runPromise(
      listPullRequestBlockingChecks({
        ...baseOptions,
        fetchImplementation: async (input) =>
          createResponse(
            input.includes('/check-runs') ? { check_runs: [{ name: 'CI', status, conclusion }] } : { statuses: [] },
          ),
      }),
    )
    expect(result).toMatchObject({ ok: true })
    if (result.ok) expect(result.checks.length > 0).toBe(blocked)
  })

  it('blocks a pending commit status even when check runs passed', async () => {
    const result = await Effect.runPromise(
      listPullRequestBlockingChecks({
        ...baseOptions,
        fetchImplementation: async (input) =>
          createResponse(
            input.includes('/check-runs')
              ? { check_runs: [{ name: 'CI', status: 'completed', conclusion: 'success' }] }
              : { statuses: [{ context: 'external', state: 'pending' }] },
          ),
      }),
    )
    expect(result).toMatchObject({ ok: true, checks: [{ name: 'external', conclusion: 'pending' }] })
  })

  it('blocks when CI has not reported any checks', async () => {
    const result = await Effect.runPromise(
      listPullRequestBlockingChecks({
        ...baseOptions,
        fetchImplementation: async (input) =>
          createResponse(input.includes('/check-runs') ? { check_runs: [] } : { statuses: [] }),
      }),
    )
    expect(result).toMatchObject({ ok: true, checks: [{ conclusion: 'pending' }] })
  })

  it('rejects malformed check data instead of treating it as passing', async () => {
    const result = await Effect.runPromise(
      listPullRequestBlockingChecks({
        ...baseOptions,
        fetchImplementation: async () => createResponse({ check_runs: [{ name: 'CI' }] }),
      }),
    )
    expect(result).toMatchObject({ ok: false, reason: 'invalid-json' })
  })

  it('skips workflow_runs metadata when all checks pass or no non-passing check spans multiple suites', async () => {
    const urls: string[] = []
    const run = (
      checkRuns: Array<{ name: string; status: string; conclusion: string | null; check_suite?: { id: number } }>,
      stopOnBlockingCheck = false,
    ) =>
      Effect.runPromise(
        listPullRequestBlockingChecks({
          ...baseOptions,
          stopOnBlockingCheck,
          fetchImplementation: async (input) => {
            urls.push(input)
            if (input.includes('/check-runs')) return createResponse({ check_runs: checkRuns })
            if (input.includes('/status?')) return createResponse({ statuses: [] })
            throw new Error(`Unexpected request: ${input}`)
          },
        }),
      )

    expect(await run([{ name: 'CI', status: 'completed', conclusion: 'success', check_suite: { id: 10 } }])).toEqual({
      ok: true,
      checks: [],
    })
    expect(urls.some((u) => u.includes('/actions/runs'))).toBe(false)
    expect(urls.some((u) => u.includes('/status?'))).toBe(true)

    urls.length = 0
    expect(
      await run([{ name: 'CI', status: 'in_progress', conclusion: null, check_suite: { id: 10 } }], true),
    ).toMatchObject({ ok: true, checks: [{ name: 'CI', conclusion: 'in_progress' }] })
    expect(urls.some((u) => u.includes('/actions/runs'))).toBe(false)
    expect(urls.some((u) => u.includes('/status?'))).toBe(false)
  })

  it('skips workflow_runs and commit statuses when stopOnBlockingCheck sees a definitive blocking check alongside a retried check, but preserves full coverage once definitive checks pass', async () => {
    const urls: string[] = []
    const fetchChecks = (inProgressUniqueCheck: boolean) =>
      Effect.runPromise(
        listPullRequestBlockingChecks({
          ...baseOptions,
          stopOnBlockingCheck: true,
          fetchImplementation: async (input) => {
            urls.push(input)
            if (input.includes('/check-runs')) {
              return createResponse({
                check_runs: [
                  checkRun(1, 'cancelled'),
                  checkRun(2, 'success'),
                  {
                    name: 'unit-tests',
                    status: inProgressUniqueCheck ? 'in_progress' : 'completed',
                    conclusion: inProgressUniqueCheck ? null : 'success',
                    check_suite: { id: 2 },
                  },
                ],
              })
            }
            if (input.includes('/actions/runs?')) {
              return createResponse({ workflow_runs: [workflowRun(1, 1), workflowRun(2, 2)] })
            }
            if (input.includes('/status?')) {
              return createResponse({ statuses: [{ context: 'external', state: 'pending' }] })
            }
            throw new Error(`Unexpected request: ${input}`)
          },
        }),
      )

    expect(await fetchChecks(true)).toMatchObject({
      ok: true,
      checks: [{ name: 'unit-tests', conclusion: 'in_progress' }],
    })
    expect(urls.some((u) => u.includes('/actions/runs'))).toBe(false)
    expect(urls.some((u) => u.includes('/status?'))).toBe(false)

    urls.length = 0
    expect(await fetchChecks(false)).toMatchObject({
      ok: true,
      checks: [{ name: 'external', conclusion: 'pending' }],
    })
    expect(urls.some((u) => u.includes('/actions/runs'))).toBe(true)
    expect(urls.some((u) => u.includes('/status?'))).toBe(true)
  })

  it('never truncates multi-page check-runs when stopOnBlockingCheck is enabled', async () => {
    const checkPages: string[] = []
    const result = await Effect.runPromise(
      listPullRequestBlockingChecks({
        ...baseOptions,
        stopOnBlockingCheck: true,
        fetchImplementation: async (input) => {
          const url = new URL(String(input))
          const page = url.searchParams.get('page')
          if (url.pathname.endsWith('/check-runs')) {
            checkPages.push(page ?? '')
            return createResponse({
              check_runs: page === '1' ? Array(100).fill(checkRun(1, 'cancelled')) : [checkRun(2, 'success')],
            })
          }
          if (url.pathname.endsWith('/actions/runs')) {
            return createResponse({ workflow_runs: [workflowRun(1, 1), workflowRun(2, 2)] })
          }
          return createResponse({ statuses: [] })
        },
      }),
    )
    expect(checkPages).toEqual(['1', '2'])
    expect(result).toEqual({ ok: true, checks: [] })
  })

  it('propagates API errors as structured results', async () => {
    const fetchStub = vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url.includes('/check-runs')) {
        return new Response('nope', { status: 500, headers: { 'content-type': 'application/json' } })
      }
      throw new Error(`unexpected url: ${url}`)
    }) as unknown as ListBlockingChecksOptions['fetchImplementation']

    const result = await Effect.runPromise(
      listPullRequestBlockingChecks({
        ...baseOptions,
        fetchImplementation: fetchStub,
      }),
    )

    expect(result.ok).toBe(false)
    if (result.ok) {
      return
    }

    expect(result.reason).toBe('http-error')
    expect(result.status).toBe(500)
  })
})
