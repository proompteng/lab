import { setImmediate } from 'node:timers/promises'

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { describe, expect, it, vi } from 'vitest'

import { COLAB_QUOTA_WAIT_TIMEOUT_MS } from './config'
import { ColabError, ColabThrottleError } from './errors'
import {
  createColabRuntimePolicy,
  isOwnedRuntimeName,
  isOwnedSessionName,
  isOwnedSessionOrRuntimeRef,
  ownerPrefix,
  scopeRuntimeId,
} from './policy'
import type { ColabUpstream, UpstreamContext } from './upstream'

const runA = 'agents/run-alpha'
const runB = 'agents/run-beta'
const prefixA = ownerPrefix(runA)
const prefixB = ownerPrefix(runB)
const context = (): UpstreamContext => ({ signal: new AbortController().signal })

const mockUpstream = (
  handler: (name: string, args: Record<string, unknown>) => Promise<CallToolResult> | CallToolResult,
) => {
  const getToken = vi.fn(async () => 'oauth-token')
  const callTool = vi.fn(async (name: string, args: Record<string, unknown>) => handler(name, args))
  const upstream = {
    initialize: vi.fn(),
    listTools: vi.fn(),
    getToken,
    callTool,
  } as unknown as ColabUpstream
  return { upstream, getToken, callTool }
}

const expectColabError = async (promise: Promise<unknown>, code: string) => {
  try {
    await promise
    expect.unreachable(`Expected ColabError(${code})`)
  } catch (error) {
    expect(error).toBeInstanceOf(ColabError)
    expect((error as ColabError).code).toBe(code)
  }
}

describe('colab-mcp ownership helpers', () => {
  it('derives deterministic 17-char RFC-1035 owner prefixes per verified caller', () => {
    expect(prefixA).toMatch(/^run-[0-9a-f]{12}-$/)
    expect(prefixA).toHaveLength(17)
    expect(ownerPrefix(runA)).toBe(prefixA)
    expect(prefixA).not.toBe(prefixB)
    expect(() => ownerPrefix('')).toThrow(ColabError)
    expect(() => ownerPrefix('   ')).toThrow(ColabError)
  })

  it('validates owned runtime and session names strictly against traversal and injection', () => {
    const ownedRuntime = `runtimes/${prefixA}gpu-1`
    const ownedSession = `${ownedRuntime}/sessions/550e8400-e29b-41d4-a716-446655440000`
    const peerRuntime = `runtimes/${prefixB}gpu-1`
    const peerSession = `${peerRuntime}/sessions/sess-1`

    expect(isOwnedRuntimeName(ownedRuntime, runA)).toBe(true)
    expect(isOwnedRuntimeName(ownedRuntime, runB)).toBe(false)
    expect(isOwnedRuntimeName(peerRuntime, runA)).toBe(false)
    expect(isOwnedRuntimeName('runtimes/personal-human', runA)).toBe(false)
    expect(isOwnedRuntimeName(`runtimes/${prefixA}`, runA)).toBe(false)
    expect(isOwnedRuntimeName(`runtimes/${prefixA}-bad`, runA)).toBe(false)
    expect(isOwnedRuntimeName(`runtimes/${prefixA}x/../${prefixB}y`, runA)).toBe(false)
    expect(isOwnedRuntimeName(`runtimes/${prefixA}x/sessions/s1`, runA)).toBe(false)
    expect(isOwnedRuntimeName(`runtimes/${prefixA}x?foo=bar`, runA)).toBe(false)
    expect(isOwnedRuntimeName(`runtimes/${prefixA}x#frag`, runA)).toBe(false)
    expect(isOwnedRuntimeName(`runtimes/${prefixA}x%2f..`, runA)).toBe(false)
    expect(isOwnedRuntimeName(ownedRuntime, '')).toBe(false)

    expect(isOwnedSessionName(ownedSession, runA)).toBe(true)
    expect(isOwnedSessionName(ownedSession, runB)).toBe(false)
    expect(isOwnedSessionName(peerSession, runA)).toBe(false)
    expect(isOwnedSessionName(ownedRuntime, runA)).toBe(false)
    expect(isOwnedSessionName(`${ownedRuntime}/sessions/..`, runA)).toBe(false)
    expect(isOwnedSessionName(`${ownedRuntime}/sessions/a..b`, runA)).toBe(false)
    expect(isOwnedSessionName(`${ownedRuntime}/sessions/s1/extra`, runA)).toBe(false)
    expect(isOwnedSessionName(`${ownedRuntime}/../${prefixB}gpu-1/sessions/s1`, runA)).toBe(false)
    expect(isOwnedSessionName(`${ownedRuntime}/sessions/s1?x=1`, runA)).toBe(false)

    expect(isOwnedSessionOrRuntimeRef(ownedRuntime, runA)).toBe(true)
    expect(isOwnedSessionOrRuntimeRef(ownedSession, runA)).toBe(true)
    expect(isOwnedSessionOrRuntimeRef(peerRuntime, runA)).toBe(false)
    expect(isOwnedSessionOrRuntimeRef(peerSession, runA)).toBe(false)
  })

  it('scopes runtime IDs deterministically within 63 chars and rejects peer prefixes', () => {
    const requestId = '11111111-1111-4111-8111-111111111111'
    expect(scopeRuntimeId(undefined, requestId, runA)).toBe(`${prefixA}${requestId}`)
    expect(scopeRuntimeId('gpu-1', requestId, runA)).toBe(`${prefixA}gpu-1`)
    expect(scopeRuntimeId(`${prefixA}gpu-1`, requestId, runA)).toBe(`${prefixA}gpu-1`)

    const longId = `a${'b'.repeat(61)}c`
    const clamped = scopeRuntimeId(longId, requestId, runA)
    expect(clamped.startsWith(prefixA)).toBe(true)
    expect(clamped.length).toBeLessThanOrEqual(63)
    expect(clamped).toMatch(/^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/)
    expect(scopeRuntimeId(longId, requestId, runA)).toBe(clamped)
    expect(isOwnedRuntimeName(`runtimes/${clamped}`, runA)).toBe(true)

    expect(() => scopeRuntimeId(`${prefixB}gpu-1`, requestId, runA)).toThrow(ColabError)
  })
})

describe('createColabRuntimePolicy security isolation', () => {
  it('fails closed when verified caller identity is missing or blank', async () => {
    const { upstream, getToken, callTool } = mockUpstream(() => ({ content: [], structuredContent: {} }))
    const call = createColabRuntimePolicy(upstream, 5)

    await expectColabError(call('list_runtimes', {}, context(), ''), 'colab_caller_required')
    await expectColabError(call('get_subscription', {}, context(), '   '), 'colab_caller_required')
    await expectColabError(call('create_runtime', { runtime: {} }, context()), 'colab_caller_required')
    expect(getToken).not.toHaveBeenCalled()
    expect(callTool).not.toHaveBeenCalled()
  })

  it('rejects unknown tool names fail-closed before fetching tokens or calling upstream', async () => {
    const { upstream, getToken, callTool } = mockUpstream(() => ({ content: [], structuredContent: {} }))
    const call = createColabRuntimePolicy(upstream, 5)

    await expectColabError(call('delete_all_runtimes', {}, context(), runA), 'colab_tool_not_allowed')
    await expectColabError(call('admin_exec', {}, context(), runA), 'colab_tool_not_allowed')
    expect(getToken).not.toHaveBeenCalled()
    expect(callTool).not.toHaveBeenCalled()
  })

  it('prefixes create_runtime runtimeId with ownerPrefix(runA) and strips connectionInfo from both structuredContent and content', async () => {
    const { upstream, callTool } = mockUpstream((name, args) => {
      if (name === 'list_runtimes') return { content: [], structuredContent: { runtimes: [] } }
      expect(name).toBe('create_runtime')
      const runtime = {
        name: `runtimes/${args.runtimeId}`,
        state: 'RUNNING',
        connectionInfo: { url: 'https://colab-proxy.internal', token: 'secret-proxy-token' },
        connection_info: { proxy_token: 'snake-secret' },
        accessToken: 'secret-access-token',
      }
      return {
        structuredContent: runtime,
        content: [{ type: 'text', text: JSON.stringify(runtime) }],
      }
    })
    const call = createColabRuntimePolicy(upstream, 5)

    const result = await call(
      'create_runtime',
      { runtime: { machineType: 'a2-highgpu-1g' }, runtimeId: 'train-job' },
      context(),
      runA,
    )
    const createCall = callTool.mock.calls.find(([tool]) => tool === 'create_runtime')
    expect(createCall?.[1].runtimeId).toBe(`${prefixA}train-job`)
    expect(result.structuredContent).toEqual({
      name: `runtimes/${prefixA}train-job`,
      state: 'RUNNING',
    })
    expect(result.content).toEqual([
      {
        type: 'text',
        text: JSON.stringify({ name: `runtimes/${prefixA}train-job`, state: 'RUNNING' }),
      },
    ])
    expect(JSON.stringify(result)).not.toMatch(
      /connectionInfo|connection_info|secret-proxy-token|snake-secret|accessToken/,
    )
  })

  it('filters list_runtimes to caller-owned runtimes only, redacts credentials, and fails closed on unparseable payloads', async () => {
    const runARuntime = {
      name: `runtimes/${prefixA}one`,
      state: 'RUNNING',
      connectionInfo: { url: 'https://a.example', token: 'tok-a' },
    }
    const runBRuntime = {
      name: `runtimes/${prefixB}one`,
      state: 'RUNNING',
      connectionInfo: { url: 'https://b.example', token: 'tok-b' },
      proxyToken: 'proxy-b',
      nested: { access_token: 'nested-secret', ok: true },
    }
    const humanRuntime = {
      name: 'runtimes/human-notebook',
      state: 'RUNNING',
      connectionInfo: { url: 'https://human.example', token: 'tok-human' },
    }
    let nextResponse: CallToolResult = {
      structuredContent: {
        runtimes: [runARuntime, runBRuntime, humanRuntime],
        nextPageToken: 'page-2',
        unreachable: [`runtimes/${prefixA}lost`, `runtimes/${prefixB}lost`, 'runtimes/human-lost'],
      },
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            runtimes: [runARuntime, runBRuntime, humanRuntime],
            nextPageToken: 'page-2',
          }),
        },
      ],
    }
    const { upstream } = mockUpstream(() => nextResponse)
    const call = createColabRuntimePolicy(upstream, 5)

    // Run B sees only its own runtime with credentials stripped and preserves pagination token.
    const listB = await call('list_runtimes', {}, context(), runB)
    expect(listB.structuredContent).toEqual({
      runtimes: [{ name: `runtimes/${prefixB}one`, state: 'RUNNING', nested: { ok: true } }],
      nextPageToken: 'page-2',
      unreachable: [`runtimes/${prefixB}lost`],
    })
    expect(listB.content).toEqual([
      {
        type: 'text',
        text: JSON.stringify({
          runtimes: [{ name: `runtimes/${prefixB}one`, state: 'RUNNING', nested: { ok: true } }],
          nextPageToken: 'page-2',
        }),
      },
    ])
    expect(JSON.stringify(listB)).not.toMatch(
      /human-notebook|tok-a|tok-b|tok-human|proxy-b|nested-secret|connectionInfo/,
    )

    // A third run with no runtimes sees an empty list.
    const listC = await call('list_runtimes', {}, context(), 'agents/run-gamma')
    expect(listC.structuredContent).toEqual({ runtimes: [], nextPageToken: 'page-2', unreachable: [] })
    expect(listC.content).toEqual([{ type: 'text', text: JSON.stringify({ runtimes: [], nextPageToken: 'page-2' }) }])

    // Unparseable non-JSON text response fails closed instead of leaking raw peer runtimes.
    nextResponse = {
      content: [{ type: 'text', text: `Runtimes: runtimes/${prefixA}one token=tok-a` }],
    }
    await expectColabError(call('list_runtimes', {}, context(), runB), 'colab_runtime_list_invalid')

    // Empty response without structuredContent or content fails closed.
    nextResponse = { content: [] }
    await expectColabError(call('list_runtimes', {}, context(), runB), 'colab_runtime_list_invalid')
  })

  it('rejects cross-run, external, traversal, missing, and conflicting-alias targets before invoking upstream', async () => {
    const { upstream, getToken, callTool } = mockUpstream(() => ({ content: [], structuredContent: {} }))
    const call = createColabRuntimePolicy(upstream, 5)

    const ownedA = `runtimes/${prefixA}gpu`
    const ownedB = `runtimes/${prefixB}gpu`
    const sessionA = `${ownedA}/sessions/s1`
    const sessionB = `${ownedB}/sessions/s1`

    const deniedCalls: Array<[string, Record<string, unknown>]> = [
      // Cross-run targets (Run B targeting Run A)
      ['get_runtime', { name: ownedA }],
      ['get_runtime', { runtimeName: ownedA }],
      ['get_runtime', { runtime_name: ownedA }],
      ['delete_runtime', { name: ownedA }],
      ['delete_runtime', { runtime_name: ownedA }],
      ['list_sessions', { parent: ownedA }],
      ['list_sessions', { runtime: ownedA }],
      ['create_session', { parent: ownedA }],
      ['create_session', { parent: ownedB, session: { name: sessionA } }],
      ['delete_session', { name: sessionA }],
      ['delete_session', { session: sessionA }],
      ['delete_session', { parent: ownedA, sessionId: 's1' }],
      ['execute_code', { code: 'print(1)', session: sessionA }],
      ['execute_code', { code: 'print(1)', name: sessionA }],
      ['execute_code', { code: 'print(1)', runtime: ownedA }],
      ['execute_code', { code: 'print(1)', parent: ownedA }],
      // Human / external runtimes
      ['get_runtime', { name: 'runtimes/human-gpu' }],
      ['delete_runtime', { name: 'runtimes/human-gpu' }],
      ['list_sessions', { parent: 'runtimes/human-gpu' }],
      ['create_session', { parent: 'runtimes/human-gpu' }],
      ['delete_session', { name: 'runtimes/human-gpu/sessions/s1' }],
      ['execute_code', { code: '1', runtime: 'runtimes/human-gpu' }],
      // Path traversal and query/fragment smuggling
      ['get_runtime', { name: `runtimes/${prefixB}x/../${prefixA}y` }],
      ['delete_runtime', { name: `runtimes/${prefixB}x/../${prefixA}y` }],
      ['list_sessions', { parent: `runtimes/${prefixB}x/../${prefixA}y` }],
      ['create_session', { parent: `runtimes/${prefixB}x?a=b` }],
      ['delete_session', { name: `${ownedB}/sessions/../${prefixA}y` }],
      ['delete_session', { name: `${ownedB}/sessions/s1/extra` }],
      ['execute_code', { code: '1', session: `${ownedB}/sessions/..` }],
      ['execute_code', { code: '1', runtime: `runtimes/${prefixB}x/../${prefixA}y` }],
      // Conflicting aliases (parameter smuggling)
      ['get_runtime', { name: ownedB, runtime_name: ownedA }],
      ['delete_runtime', { name: ownedB, runtimeName: ownedA }],
      ['list_sessions', { parent: ownedB, runtime: ownedA }],
      ['create_session', { parent: ownedB, runtime: ownedA }],
      ['delete_session', { name: sessionB, session: sessionA }],
      ['delete_session', { parent: ownedB, name: sessionA }],
      ['execute_code', { code: '1', runtime: ownedB, session: sessionA }],
      ['execute_code', { code: '1', runtime: ownedB, parent: ownedA }],
      ['execute_code', { code: '1', runtime: ownedB, runtimeId: `${prefixA}gpu` }],
      // Missing or incomplete target
      ['get_runtime', {}],
      ['delete_runtime', {}],
      ['list_sessions', {}],
      ['create_session', {}],
      ['delete_session', {}],
      ['delete_session', { name: ownedB }],
      ['delete_session', { parent: ownedB }],
      ['delete_session', { session: 's1' }],
      ['execute_code', { code: '1' }],
      ['execute_code', { code: '1', session: 's1' }],
      ['execute_code', { code: '1', session: ownedB }],
      // create_runtime attempting to pass unowned runtime.name or peer prefix
      ['create_runtime', { runtime: { name: ownedA }, runtimeId: 'ok' }],
      ['create_runtime', { runtime: {}, runtimeId: `${prefixA}hijack` }],
    ]

    for (const [toolName, toolArgs] of deniedCalls) {
      await expectColabError(call(toolName, toolArgs, context(), runB), 'colab_runtime_forbidden')
    }
    expect(getToken).not.toHaveBeenCalled()
    expect(callTool).not.toHaveBeenCalled()
  })

  it('enforces global maxConcurrentRuntimes across Run A, Run B, and external runtimes while preserving idempotent retries', async () => {
    const requestId = '55555555-5555-4555-8555-555555555555'
    const runtimes: Array<{ name: string }> = [
      { name: `runtimes/${prefixA}r1` },
      { name: `runtimes/${prefixB}r2` },
      { name: 'runtimes/human-r3' },
      { name: 'runtimes/human-r4' },
    ]
    let createAttempt = 0
    const { upstream } = mockUpstream((name, args) => {
      if (name === 'list_runtimes') return { content: [], structuredContent: { runtimes } }
      if (name === 'create_runtime') {
        createAttempt++
        if (createAttempt === 1) {
          return { isError: true, content: [{ type: 'text', text: '{"error":{"status":"DEADLINE_EXCEEDED"}}' }] }
        }
        return {
          content: [],
          structuredContent: {
            name: `runtimes/${args.runtimeId}`,
            connectionInfo: { token: 'strip-me' },
          },
        }
      }
      return { content: [], structuredContent: {} }
    })
    const call = createColabRuntimePolicy(upstream, 5)

    // Run A claims the 5th global slot and gets DEADLINE_EXCEEDED.
    const timedOut = await call(
      'create_runtime',
      { runtime: { region: 'us-central1' }, runtimeId: 'r5', requestId },
      context(),
      runA,
    )
    expect(timedOut.isError).toBe(true)

    // Run B cannot claim a 6th global slot (4 active across A+B+human + 1 reserved by A = 5/5).
    await expectColabError(
      call('create_runtime', { runtime: { region: 'us-central1' }, runtimeId: 'r5', requestId }, context(), runB),
      'colab_runtime_limit_reached',
    )

    // Run B cannot hijack Run A's prefixed runtimeId reservation.
    await expectColabError(
      call(
        'create_runtime',
        { runtime: { region: 'us-central1' }, runtimeId: `${prefixA}r5`, requestId },
        context(),
        runB,
      ),
      'colab_runtime_forbidden',
    )

    // Run A's matching idempotent retry succeeds at 5/5 capacity and redacts connectionInfo.
    const retried = await call(
      'create_runtime',
      { runtime: { region: 'us-central1' }, runtimeId: 'r5', requestId },
      context(),
      runA,
    )
    expect(retried.structuredContent).toEqual({ name: `runtimes/${prefixA}r5` })
    expect(createAttempt).toBe(2)
  })

  it('retains an uncertain reservation when a matching retry is rejected with HTTP 429/401 or error payload', async () => {
    const requestId = '33333333-3333-4333-8333-333333333333'
    const runtimes = [
      { name: `runtimes/${prefixA}r1` },
      { name: `runtimes/${prefixB}r2` },
      { name: 'runtimes/human-r3' },
      { name: 'runtimes/human-r4' },
    ]
    let createAttempt = 0
    const { upstream } = mockUpstream((name, args) => {
      if (name === 'list_runtimes') return { content: [], structuredContent: { runtimes } }
      if (name === 'create_runtime') {
        createAttempt++
        if (createAttempt === 1) {
          return { isError: true, content: [{ type: 'text', text: '{"error":{"status":"DEADLINE_EXCEEDED"}}' }] }
        }
        if (createAttempt === 2) {
          throw new ColabError('colab_upstream_error', 'Colab returned HTTP 429.', true)
        }
        if (createAttempt === 3) {
          return { isError: true, content: [{ type: 'text', text: '{"error":{"status":"PERMISSION_DENIED"}}' }] }
        }
        return {
          content: [],
          structuredContent: { name: `runtimes/${args.runtimeId}`, connectionInfo: { token: 'strip-me' } },
        }
      }
      return { content: [], structuredContent: {} }
    })
    const call = createColabRuntimePolicy(upstream, 5)

    // Attempt 1: times out, keeping the 5th slot reserved.
    const timedOut = await call(
      'create_runtime',
      { runtime: { region: 'us-central1' }, runtimeId: 'r5', requestId },
      context(),
      runA,
    )
    expect(timedOut.isError).toBe(true)

    // Attempt 2: matching retry hits HTTP 429 (creationRejected=true) — error propagates, reservation stays held.
    await expectColabError(
      call('create_runtime', { runtime: { region: 'us-central1' }, runtimeId: 'r5', requestId }, context(), runA),
      'colab_upstream_error',
    )
    await expectColabError(
      call('create_runtime', { runtime: { region: 'us-central1' }, runtimeId: 'r6' }, context(), runB),
      'colab_runtime_limit_reached',
    )

    // Attempt 3: matching retry returns an error payload — reservation still stays held.
    const deniedRetry = await call(
      'create_runtime',
      { runtime: { region: 'us-central1' }, runtimeId: 'r5', requestId },
      context(),
      runA,
    )
    expect(deniedRetry.isError).toBe(true)
    await expectColabError(
      call('create_runtime', { runtime: { region: 'us-central1' }, runtimeId: 'r6' }, context(), runB),
      'colab_runtime_limit_reached',
    )

    // Attempt 4: subsequent matching retry still succeeds at 5/5 capacity.
    const completed = await call(
      'create_runtime',
      { runtime: { region: 'us-central1' }, runtimeId: 'r5', requestId },
      context(),
      runA,
    )
    expect(completed.structuredContent).toEqual({ name: `runtimes/${prefixA}r5` })
    expect(createAttempt).toBe(4)
  })

  it('reconciles reservations observed via list_runtimes so stopped runtimes do not leak slots', async () => {
    const activeRuntimes: Array<{ name: string }> = []
    const { upstream } = mockUpstream((name, args) => {
      if (name === 'list_runtimes') return { content: [], structuredContent: { runtimes: [...activeRuntimes] } }
      if (name === 'create_runtime') {
        const created = `runtimes/${args.runtimeId}`
        activeRuntimes.push({ name: created })
        return { content: [], structuredContent: { name: created } }
      }
      return { content: [], structuredContent: {} }
    })
    const call = createColabRuntimePolicy(upstream, 5)

    // Five successive runs create a runtime, observe it via list_runtimes, and the runtime then stops upstream.
    for (let index = 1; index <= 5; index++) {
      const caller = `agents/run-${index}/uid-${index}`
      const created = await call('create_runtime', { runtime: {}, runtimeId: `rt${index}` }, context(), caller)
      expect(created.structuredContent).toEqual({ name: `runtimes/${ownerPrefix(caller)}rt${index}` })
      const listed = await call('list_runtimes', {}, context(), caller)
      expect(listed.structuredContent).toEqual({ runtimes: [{ name: `runtimes/${ownerPrefix(caller)}rt${index}` }] })
      activeRuntimes.length = 0
    }

    // Because each runtime was observed via list_runtimes before stopping, none leaked a slot.
    const sixthCaller = 'agents/run-6/uid-6'
    const sixth = await call('create_runtime', { runtime: {}, runtimeId: 'rt6' }, context(), sixthCaller)
    expect(sixth.structuredContent).toEqual({ name: `runtimes/${ownerPrefix(sixthCaller)}rt6` })
  })

  it('releases the slot immediately when create_runtime returns a plain-text RESOURCE_EXHAUSTED tool error', async () => {
    let attempt = 0
    const { upstream } = mockUpstream(async (name, args) => {
      if (name === 'list_runtimes')
        return { content: [{ type: 'text', text: '{"runtimes":[]}' }], structuredContent: { runtimes: [] } }
      if (name === 'create_runtime') {
        attempt += 1
        if (attempt === 1) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'RPC failed: RESOURCE_EXHAUSTED: no available GPU capacity for A100' }],
          }
        }
        const payload = { name: `runtimes/${String(args.runtimeId)}` }
        return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload }
      }
      return { content: [{ type: 'text', text: '{}' }], structuredContent: {} }
    })
    const call = createColabRuntimePolicy(upstream, 1)

    const failed = await call('create_runtime', { runtime: { accelerator: 'A100' }, runtimeId: 'rt1' }, context(), runA)
    expect(failed.isError).toBe(true)

    const fallback = await call('create_runtime', { runtime: { accelerator: 'L4' }, runtimeId: 'rt2' }, context(), runA)
    expect(fallback.isError).toBeUndefined()
    expect(fallback.structuredContent).toEqual({ name: `runtimes/${prefixA}rt2` })
  })

  it('releases an unrecognized create_runtime tool_error immediately when get_runtime confirms NOT_FOUND', async () => {
    let attempt = 0
    const { upstream } = mockUpstream(async (name, args) => {
      if (name === 'list_runtimes')
        return { content: [{ type: 'text', text: '{"runtimes":[]}' }], structuredContent: { runtimes: [] } }
      if (name === 'get_runtime') {
        return { isError: true, content: [{ type: 'text', text: 'NOT_FOUND: runtime does not exist' }] }
      }
      if (name === 'create_runtime') {
        attempt += 1
        if (attempt === 1) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'INTERNAL: backend assignment failed for A100' }],
          }
        }
        const payload = { name: `runtimes/${String(args.runtimeId)}` }
        return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload }
      }
      return { content: [{ type: 'text', text: '{}' }], structuredContent: {} }
    })
    const call = createColabRuntimePolicy(upstream, 1)

    const failed = await call('create_runtime', { runtime: { accelerator: 'A100' }, runtimeId: 'rt1' }, context(), runA)
    expect(failed.isError).toBe(true)

    const fallback = await call('create_runtime', { runtime: { accelerator: 'L4' }, runtimeId: 'rt2' }, context(), runA)
    expect(fallback.isError).toBeUndefined()
    expect(fallback.structuredContent).toEqual({ name: `runtimes/${prefixA}rt2` })
  })

  it('expires unobserved reservations absent from list_runtimes after the grace TTL', async () => {
    let clock = 1_000
    let attempt = 0
    const { upstream } = mockUpstream(async (name, args) => {
      if (name === 'list_runtimes')
        return { content: [{ type: 'text', text: '{"runtimes":[]}' }], structuredContent: { runtimes: [] } }
      if (name === 'create_runtime') {
        attempt += 1
        if (attempt === 1) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'DEADLINE_EXCEEDED: upstream runtime provisioning timed out' }],
          }
        }
        const payload = { name: `runtimes/${String(args.runtimeId)}` }
        return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload }
      }
      return { content: [{ type: 'text', text: '{}' }], structuredContent: {} }
    })
    const call = createColabRuntimePolicy(upstream, 1, { unobservedTtlMs: 120_000, now: () => clock })

    const timedOut = await call('create_runtime', { runtime: {}, runtimeId: 'rt1' }, context(), runA)
    expect(timedOut.isError).toBe(true)

    // Still held within the grace window so concurrent creates cannot exceed the cap.
    clock += 60_000
    await expectColabError(
      call('create_runtime', { runtime: {}, runtimeId: 'rt2' }, context(), runB),
      'colab_runtime_limit_reached',
    )

    // After the grace TTL passes and list_runtimes still shows nothing upstream, the phantom slot expires.
    clock += 60_000
    const recovered = await call('create_runtime', { runtime: {}, runtimeId: 'rt2' }, context(), runB)
    expect(recovered.structuredContent).toEqual({ name: `runtimes/${prefixB}rt2` })
  })

  it('clears an unobserved reservation immediately when get_runtime confirms NOT_FOUND', async () => {
    let attempt = 0
    const { upstream } = mockUpstream(async (name, args) => {
      if (name === 'list_runtimes')
        return { content: [{ type: 'text', text: '{"runtimes":[]}' }], structuredContent: { runtimes: [] } }
      if (name === 'create_runtime') {
        attempt += 1
        if (attempt === 1) {
          return { isError: true, content: [{ type: 'text', text: 'DEADLINE_EXCEEDED: timed out' }] }
        }
        const payload = { name: `runtimes/${String(args.runtimeId)}` }
        return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload }
      }
      if (name === 'get_runtime') {
        return { isError: true, content: [{ type: 'text', text: 'NOT_FOUND: runtime does not exist' }] }
      }
      return { content: [{ type: 'text', text: '{}' }], structuredContent: {} }
    })
    const call = createColabRuntimePolicy(upstream, 1)

    await call('create_runtime', { runtime: {}, runtimeId: 'rt1' }, context(), runA)
    const missing = await call('get_runtime', { name: `runtimes/${prefixA}rt1` }, context(), runA)
    expect(missing.isError).toBe(true)

    const next = await call('create_runtime', { runtime: {}, runtimeId: 'rt2' }, context(), runB)
    expect(next.structuredContent).toEqual({ name: `runtimes/${prefixB}rt2` })
  })

  it('does not delete a newer unobserved reservation when an overlapping stale get_runtime returns NOT_FOUND', async () => {
    let releaseGet!: () => void
    let notifyGetStarted!: () => void
    const getInFlight = new Promise<void>((resolve) => {
      notifyGetStarted = resolve
    })
    const getGate = new Promise<void>((resolve) => {
      releaseGet = resolve
    })
    const { upstream } = mockUpstream(async (name, args) => {
      if (name === 'list_runtimes') {
        return { content: [{ type: 'text', text: '{"runtimes":[]}' }], structuredContent: { runtimes: [] } }
      }
      if (name === 'get_runtime') {
        notifyGetStarted()
        await getGate
        return { isError: true, content: [{ type: 'text', text: 'NOT_FOUND: runtime does not exist' }] }
      }
      if (name === 'create_runtime') {
        const payload = { name: `runtimes/${String(args.runtimeId)}` }
        return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload }
      }
      return { content: [{ type: 'text', text: '{}' }], structuredContent: {} }
    })
    const call = createColabRuntimePolicy(upstream, 1)

    const staleGet = call('get_runtime', { name: `runtimes/${prefixA}rt1` }, context(), runA)
    await getInFlight

    // While get_runtime is in flight, create_runtime creates rt1 and establishes a fresh unobserved reservation.
    const created = await call('create_runtime', { runtime: {}, runtimeId: 'rt1' }, context(), runA)
    expect(created.structuredContent).toEqual({ name: `runtimes/${prefixA}rt1` })

    // Now the stale get_runtime returns NOT_FOUND; it must NOT clear the newer reservation.
    releaseGet()
    const missing = await staleGet
    expect(missing.isError).toBe(true)

    await expectColabError(
      call('create_runtime', { runtime: {}, runtimeId: 'rt2' }, context(), runB),
      'colab_runtime_limit_reached',
    )
  })

  it('keeps an unobserved reservation protected from a stale empty list_runtimes even after a successful get_runtime', async () => {
    let releaseList!: () => void
    let notifyListStarted!: () => void
    let listCallCount = 0
    const listInFlight = new Promise<void>((resolve) => {
      notifyListStarted = resolve
    })
    const listGate = new Promise<void>((resolve) => {
      releaseList = resolve
    })
    const { upstream } = mockUpstream(async (name, args) => {
      if (name === 'list_runtimes') {
        listCallCount += 1
        if (listCallCount === 2) {
          notifyListStarted()
          await listGate
        }
        return { content: [{ type: 'text', text: '{"runtimes":[]}' }], structuredContent: { runtimes: [] } }
      }
      if (name === 'create_runtime') {
        const payload = { name: `runtimes/${String(args.runtimeId)}` }
        return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload }
      }
      if (name === 'get_runtime') {
        const payload = { name: String(args.name) }
        return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload }
      }
      return { content: [{ type: 'text', text: '{}' }], structuredContent: {} }
    })
    const call = createColabRuntimePolicy(upstream, 1)

    // Create A (phase='unobserved' because list_runtimes hasn't listed it yet).
    const createdA = await call('create_runtime', { runtime: {}, runtimeId: 'rt1' }, context(), runA)
    expect(createdA.structuredContent).toEqual({ name: `runtimes/${prefixA}rt1` })

    // Start B's admission list_runtimes (2nd call), paused while A is still absent from list_runtimes.
    const createB = call('create_runtime', { runtime: {}, runtimeId: 'rt2' }, context(), runB)
    await listInFlight

    // A becomes readable via get_runtime; must NOT promote to list-observed and allow B's stale list to delete A.
    const gotA = await call('get_runtime', { name: `runtimes/${prefixA}rt1` }, context(), runA)
    expect(gotA.structuredContent).toEqual({ name: `runtimes/${prefixA}rt1` })

    // Release B's stale empty admission list; B MUST still be blocked by A's unobserved reservation.
    releaseList()
    await expectColabError(createB, 'colab_runtime_limit_reached')
  })

  it('releases reservations immediately on plain-text Precondition check failed and per-minute quota errors', async () => {
    const errors = [
      'L4 create_runtime: Precondition check failed.',
      "Quota exceeded for quota metric 'Create Runtime requests' and limit 'Create Runtime requests per minute per user' of service 'colaboratory.googleapis.com'.",
    ]
    let attempt = 0
    const { upstream } = mockUpstream(async (name, args) => {
      if (name === 'list_runtimes')
        return { content: [{ type: 'text', text: '{"runtimes":[]}' }], structuredContent: { runtimes: [] } }
      if (name === 'create_runtime') {
        attempt += 1
        if (attempt <= errors.length) {
          return { isError: true, content: [{ type: 'text', text: errors[attempt - 1]! }] }
        }
        const payload = { name: `runtimes/${String(args.runtimeId)}` }
        return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload }
      }
      return { content: [{ type: 'text', text: '{}' }], structuredContent: {} }
    })
    const call = createColabRuntimePolicy(upstream, 1)

    const precond = await call(
      'create_runtime',
      { runtime: { accelerator: 'H100' }, runtimeId: 'rt1' },
      context(),
      runA,
    )
    expect(precond.isError).toBe(true)
    const quota = await call('create_runtime', { runtime: { accelerator: 'G4' }, runtimeId: 'rt2' }, context(), runA)
    expect(quota.isError).toBe(true)
    const ok = await call('create_runtime', { runtime: { accelerator: 'L4' }, runtimeId: 'rt3' }, context(), runA)
    expect(ok.isError).toBeUndefined()
    expect(ok.structuredContent).toEqual({ name: `runtimes/${prefixA}rt3` })
  })

  it('rotates verified callers rather than letting one upload take every slot', async () => {
    const dispatched: string[] = []
    const { upstream } = mockUpstream((_, args) => {
      dispatched.push(String(args.code))
      return { content: [] }
    })
    let clock = 0
    const call = createColabRuntimePolicy(upstream, 10, {
      now: () => clock,
      rateLimits: {
        executeCodePerMinute: 2,
        sleep: async (ms) => {
          clock += ms
        },
      },
    })
    const run = (caller: string, code: string) =>
      call('execute_code', { session: `runtimes/${ownerPrefix(caller)}gpu/sessions/upload`, code }, context(), caller)
    await Promise.all([run(runA, 'a1'), run(runA, 'a2'), run(runA, 'a3'), run(runB, 'b1'), run(runB, 'b2')])
    expect(dispatched).toEqual(['a1', 'b1', 'a2', 'b2', 'a3'])
    expect(clock).toBe(124_000)
  })

  it('shares seven starts per window across ten uploading AgentRuns without starving late callers', async () => {
    let clock = 0
    const starts: { code: unknown; time: number }[] = []
    const { upstream } = mockUpstream((_, args) => {
      starts.push({ code: args.code, time: clock })
      return { content: [] }
    })
    const call = createColabRuntimePolicy(upstream, 10, {
      now: () => clock,
      rateLimits: {
        executeCodePerMinute: 7,
        sleep: async (ms) => {
          await setImmediate()
          clock += ms
        },
      },
    })
    const runs = Array.from({ length: 10 }, (_, i) => `agents/run/${i}`)
    const chunks = [0, 1, 2]
    await Promise.all(
      runs.flatMap((run) =>
        chunks.map((n) => {
          const session = `runtimes/${ownerPrefix(run)}gpu/sessions/data`
          return call('execute_code', { session, code: `${run}:${n}` }, context(), run)
        }),
      ),
    )
    expect(starts.map(({ code }) => code)).toEqual(chunks.flatMap((n) => runs.map((run) => `${run}:${n}`)))
    expect(starts.map(({ time }) => time)).toEqual(starts.map((_, i) => Math.floor(i / 7) * 62_000))
    expect(clock).toBeLessThan(COLAB_QUOTA_WAIT_TIMEOUT_MS)
  })

  it('shares a throttle across callers, rechecks quota and OAuth on retry, and cancels queued uploads', async () => {
    const blocked = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    let clock = 0
    const starts: number[] = []
    const { upstream, getToken } = mockUpstream(() => {
      starts.push(clock)
      if (starts.length === 1) throw new ColabThrottleError('RATE_LIMITED', 20)
      return { content: [] }
    })
    const call = createColabRuntimePolicy(upstream, 10, {
      now: () => clock,
      rateLimits: {
        executeCodePerMinute: 2,
        sleep: async (ms) => {
          blocked.resolve()
          await resume.promise
          await setImmediate()
          clock += ms
        },
      },
    })
    const run = (caller: string, ctx = context()) =>
      call('execute_code', { runtime: `runtimes/${ownerPrefix(caller)}gpu`, code: '1' }, ctx, caller)
    const first = run(runA)
    await blocked.promise
    const cancelled = new AbortController()
    const pending = run(runA, { signal: cancelled.signal })
    cancelled.abort()
    await expect(pending).rejects.toThrow()
    const second = run(runB)
    const third = run(runA)
    expect(getToken).toHaveBeenCalledTimes(1)
    resume.resolve()
    await Promise.all([first, second, third])
    expect(starts).toEqual([0, 20_000, 62_000, 82_000])
    expect(getToken).toHaveBeenCalledTimes(4)
  })

  it('bounds transport throttles across all retries and lets cancellation interrupt the shared pause', async () => {
    let clock = 0
    const { upstream, callTool } = mockUpstream(() => {
      throw new ColabThrottleError('RATE_LIMITED', 62)
    })
    const args = { session: `runtimes/${prefixA}gpu/sessions/s1`, code: '1' }
    const call = createColabRuntimePolicy(upstream, 10, {
      now: () => clock,
      rateLimits: {
        executeCodePerMinute: 7,
        sleep: async (ms) => {
          clock += ms
        },
      },
    })
    await expect(call('execute_code', args, context(), runA)).rejects.toMatchObject({ retryAfterSeconds: 62 })
    expect(clock).toBe(124_000)
    expect(callTool).toHaveBeenCalledTimes(3)

    const controller = new AbortController()
    const waiting = createColabRuntimePolicy(upstream, 10, { rateLimits: { waitTimeoutMs: 120_000 } })
    const result = waiting('execute_code', args, { signal: controller.signal }, runA)
    await setImmediate()
    controller.abort()
    await expect(result).rejects.toThrow()
    expect(callTool).toHaveBeenCalledTimes(4)
  })

  it('admits a ten-run wave without increasing the shared create quota or exhausting its wait budget', async () => {
    let clock = 0
    const starts: number[] = []
    const { upstream } = mockUpstream((name, args) => {
      if (name === 'list_runtimes') return { content: [], structuredContent: { runtimes: [] } }
      starts.push(clock)
      return { content: [], structuredContent: { name: `runtimes/${String(args.runtimeId)}` } }
    })
    const call = createColabRuntimePolicy(upstream, 10, {
      now: () => clock,
      rateLimits: {
        createRuntimePerMinute: 2,
        sleep: async (ms) => {
          clock += ms
        },
      },
    })
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        call('create_runtime', { runtime: {}, runtimeId: 'gpu' }, context(), `agents/run/${i}`),
      ),
    )
    expect(starts).toEqual([0, 0, 62000, 62000, 124000, 124000, 186000, 186000, 248000, 248000])
    expect(clock).toBeLessThan(COLAB_QUOTA_WAIT_TIMEOUT_MS)
  })

  it('paces create_runtime and execute_code inside sliding windows and releases reservations if aborted while queued', async () => {
    let clock = 10_000
    const sleeps: number[] = []
    const created: string[] = []
    const { upstream } = mockUpstream(async (name, args) => {
      if (name === 'list_runtimes')
        return { content: [{ type: 'text', text: '{"runtimes":[]}' }], structuredContent: { runtimes: [] } }
      if (name === 'create_runtime') {
        created.push(String(args.runtimeId))
        return { isError: true, content: [{ type: 'text', text: 'Precondition check failed.' }] }
      }
      return { content: [{ type: 'text', text: '{}' }], structuredContent: {} }
    })
    const call = createColabRuntimePolicy(upstream, 4, {
      now: () => clock,
      rateLimits: {
        createRuntimePerMinute: 2,
        executeCodePerMinute: 2,
        windowMs: 62_000,
        sleep: async (ms, signal) => {
          signal.throwIfAborted()
          sleeps.push(ms)
          clock += ms
        },
      },
    })

    await call('create_runtime', { runtime: {}, runtimeId: 'rt1' }, context(), runA)
    clock += 1_000
    await call('create_runtime', { runtime: {}, runtimeId: 'rt2' }, context(), runA)
    clock += 1_000
    await call('create_runtime', { runtime: {}, runtimeId: 'rt3' }, context(), runA)
    expect(sleeps).toEqual([60_000])
    expect(created).toHaveLength(3)

    const session = `runtimes/${prefixA}rt1/sessions/s1`
    await call('execute_code', { session, code: '1' }, context(), runA)
    await call('execute_code', { session, code: '2' }, context(), runA)
    await call('execute_code', { session, code: '3' }, context(), runA)
    expect(sleeps).toEqual([60_000, 62_000])

    // Aborted waiter must release its reservation without hitting upstream create_runtime.
    const abortController = new AbortController()
    abortController.abort(new DOMException('cancelled', 'AbortError'))
    await expect(
      call('create_runtime', { runtime: {}, runtimeId: 'rt4' }, { signal: abortController.signal }, runA),
    ).rejects.toThrow()
    expect(created).toHaveLength(3)
    const recovered = await call('create_runtime', { runtime: {}, runtimeId: 'rt4' }, context(), runA)
    expect(recovered.isError).toBe(true)
    expect(created).toHaveLength(4)
  })

  it('aborts a queued waiter behind a sleeping predecessor immediately and frees its concurrency slot', async () => {
    let clock = 10_000
    const created: string[] = []
    let releaseFirstSleep!: () => void
    let notifyFirstSleepStarted!: () => void
    const firstSleepStarted = new Promise<void>((resolve) => {
      notifyFirstSleepStarted = resolve
    })
    const firstSleepGate = new Promise<void>((resolve) => {
      releaseFirstSleep = resolve
    })
    let sleepCount = 0

    const { upstream } = mockUpstream(async (name, args) => {
      if (name === 'list_runtimes')
        return { content: [{ type: 'text', text: '{"runtimes":[]}' }], structuredContent: { runtimes: [] } }
      if (name === 'create_runtime') {
        created.push(String(args.runtimeId))
        return { isError: true, content: [{ type: 'text', text: 'Precondition check failed.' }] }
      }
      return { content: [{ type: 'text', text: '{}' }], structuredContent: {} }
    })

    const call = createColabRuntimePolicy(upstream, 2, {
      now: () => clock,
      rateLimits: {
        createRuntimePerMinute: 1,
        windowMs: 62_000,
        sleep: async (ms, signal) => {
          signal.throwIfAborted()
          sleepCount += 1
          if (sleepCount === 1) {
            notifyFirstSleepStarted()
            await firstSleepGate
            signal.throwIfAborted()
          }
          clock += ms
        },
      },
    })

    // Consume the 1/min slot.
    await call('create_runtime', { runtime: {}, runtimeId: 'rt1' }, context(), runA)
    expect(created).toEqual([`${prefixA}rt1`])

    // rt2 takes concurrency slot 1/2 and blocks inside sleep.
    const rt2Promise = call('create_runtime', { runtime: {}, runtimeId: 'rt2' }, context(), runA)
    await firstSleepStarted

    // rt3 takes concurrency slot 2/2 and queues behind rt2 in the limiter.
    const rt3Abort = new AbortController()
    const rt3Promise = call('create_runtime', { runtime: {}, runtimeId: 'rt3' }, { signal: rt3Abort.signal }, runB)
    // Allow rt3's admission check to complete so it sits queued in the rate limiter.
    await Promise.resolve()
    await Promise.resolve()

    // Abort rt3 while rt2 is still blocked in sleep: rt3 must reject immediately and free slot 2/2.
    rt3Abort.abort(new DOMException('client cancelled', 'AbortError'))
    await expect(rt3Promise).rejects.toThrow()

    // rt4 can now claim slot 2/2 immediately instead of hitting colab_runtime_limit_reached.
    const rt4Promise = call('create_runtime', { runtime: {}, runtimeId: 'rt4' }, context(), runB)

    // Unblock rt2 so both rt2 and rt4 finish in order without rt3 ever calling upstream.
    releaseFirstSleep()
    const [rt2Result, rt4Result] = await Promise.all([rt2Promise, rt4Promise])
    expect(rt2Result.isError).toBe(true)
    expect(rt4Result.isError).toBe(true)
    expect(created).toEqual([`${prefixA}rt1`, `${prefixA}rt2`, `${prefixB}rt4`])
  })

  it('records quota timestamps after OAuth token refresh and bounds queue wait separately from execution', async () => {
    let clock = 10_000
    const sleeps: number[] = []
    let tokenCalls = 0
    const { upstream, getToken } = mockUpstream(async () => ({ content: [], structuredContent: {} }))
    getToken.mockImplementation(async () => {
      tokenCalls += 1
      // First call simulates a 5-second OAuth refresh right before dispatch.
      if (tokenCalls === 1) clock += 5_000
      return `oauth-token-${tokenCalls}`
    })

    const call = createColabRuntimePolicy(upstream, 4, {
      now: () => clock,
      rateLimits: {
        executeCodePerMinute: 1,
        windowMs: 62_000,
        waitTimeoutMs: 25,
        sleep: async (ms, signal) => {
          signal.throwIfAborted()
          sleeps.push(ms)
          clock += ms
        },
      },
    })

    const session = `runtimes/${prefixA}rt1/sessions/s1`
    // Dispatched at clock = 15_000 (after 5s OAuth refresh).
    await call('execute_code', { session, code: '1' }, context(), runA)
    expect(clock).toBe(15_000)

    // Second call arrives immediately at clock = 15_000 and must wait a full 62_000ms (not 57_000ms).
    await call('execute_code', { session, code: '2' }, context(), runA)
    expect(sleeps).toEqual([62_000])
    expect(clock).toBe(77_000)

    // A separate policy with a hanging sleep verifies waitTimeoutMs bounds queue wait with RATE_LIMITED
    // without aborting the caller's execution signal.
    const { upstream: blockedUpstream } = mockUpstream(async (name) =>
      name === 'list_runtimes'
        ? { content: [{ type: 'text', text: '{"runtimes":[]}' }], structuredContent: { runtimes: [] } }
        : { isError: true, content: [{ type: 'text', text: 'Precondition check failed.' }] },
    )
    const blockedCall = createColabRuntimePolicy(blockedUpstream, 1, {
      now: () => 10_000,
      rateLimits: {
        createRuntimePerMinute: 1,
        windowMs: 62_000,
        waitTimeoutMs: 20,
      },
    })
    await blockedCall('create_runtime', { runtime: {}, runtimeId: 'rt1' }, context(), runA)
    const callerCtx = context()
    await expectColabError(
      blockedCall('create_runtime', { runtime: {}, runtimeId: 'rt2' }, callerCtx, runA),
      'colab_rate_limit_timeout',
    )
    expect(callerCtx.signal.aborted).toBe(false)
  })
})
