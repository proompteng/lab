import { expect, test } from 'bun:test'
import { WorkerLifecycle } from './worker-lifecycle'
import type { ConsumerState } from './event-consumer'

const setup = (state: ConsumerState = 'running') => {
  const calls: string[] = []
  const lifecycle = new WorkerLifecycle()
  const worker = Promise.withResolvers<void>()
  const aligned = Promise.withResolvers<void>()
  const starting = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const deps = {
    worker: {
      run: () => worker.promise,
      shutdown: async () => {
        calls.push('worker')
        worker.resolve()
      },
    },
    align: (signal: AbortSignal) => {
      signal.addEventListener('abort', () => aligned.reject(signal.reason), { once: true })
      return aligned.promise
    },
    consumer: {
      start: async () => {
        calls.push('start')
        starting.resolve()
        await started.promise
      },
      state: () => state,
      stop: async () => {
        calls.push('consumer')
      },
    },
  }
  return { lifecycle, worker, aligned, starting, started, calls, deps }
}

test('a signal during routing fences late startup and drains once', async () => {
  const { lifecycle, aligned, calls, deps } = setup()
  const running = lifecycle.run(deps)
  expect(lifecycle.phase).toBe('aligning')
  lifecycle.drain()
  lifecycle.drain()
  expect(lifecycle.phase).toBe('draining')
  aligned.resolve()
  await running
  expect(lifecycle.phase).toBe('stopped')
  expect(calls).toEqual(['consumer', 'worker'])
})

test('a signal during consumer startup waits for the start before closing it', async () => {
  const { lifecycle, aligned, starting, started, calls, deps } = setup()
  const running = lifecycle.run(deps)
  aligned.resolve()
  await starting.promise
  expect(lifecycle.phase).toBe('starting-consumer')
  lifecycle.drain()
  expect(lifecycle.health('running', true, true).live).toBe(false)
  started.resolve()
  await running
  expect(calls).toEqual(['start', 'consumer', 'worker'])
  expect(lifecycle.phase).toBe('stopped')
})

test('readiness follows current consumer and TTL evidence, then closes immediately on drain', async () => {
  const { lifecycle, aligned, started, deps } = setup('disabled')
  expect(lifecycle.health('disabled', true, true).ready).toBe(false)
  const running = lifecycle.run(deps)
  aligned.resolve()
  started.resolve()
  await Bun.sleep(0)
  expect(lifecycle.phase).toBe('running')
  for (const consumer of ['running', 'disabled', 'stopped'] as const) {
    expect(lifecycle.health(consumer, true, true).ready).toBe(consumer !== 'stopped')
    expect(lifecycle.health(consumer, true, false)).toMatchObject({ live: true, ready: false })
    expect(lifecycle.health(consumer, false, true)).toMatchObject({ live: false, ready: false })
  }
  lifecycle.drain()
  expect(lifecycle.health('running', true, true)).toMatchObject({ live: false, ready: false })
  await running
})

test('a required consumer that never starts fails startup and shuts the worker down', async () => {
  const { lifecycle, aligned, started, deps, calls } = setup('stopped')
  aligned.resolve()
  started.resolve()
  await expect(lifecycle.run(deps)).rejects.toThrow('did not start')
  expect(calls).toEqual(['start', 'consumer', 'worker'])
})

test('early worker exit cannot leave a consumer or a healthy server behind', async () => {
  const { lifecycle, worker, calls, deps } = setup()
  const running = lifecycle.run(deps)
  worker.resolve()
  await expect(running).rejects.toThrow('during startup')
  expect(calls).toEqual(['consumer', 'worker'])
  expect(lifecycle.health('running', true, true).live).toBe(false)
})

test('consumer cleanup failure still shuts the worker down', async () => {
  const { lifecycle, calls, deps } = setup()
  deps.consumer.stop = async () => {
    throw new Error('consumer shutdown failed')
  }
  const running = lifecycle.run(deps)
  lifecycle.drain()
  await expect(running).rejects.toThrow('consumer shutdown failed')
  expect(calls).toEqual(['worker'])
})

test('worker failure during consumer startup withdraws liveness before startup can finish', async () => {
  const { lifecycle, worker, aligned, started, starting, calls, deps } = setup()
  const running = lifecycle.run(deps)
  aligned.resolve()
  await starting.promise
  worker.reject(new Error('worker unavailable'))
  await Bun.sleep(0)
  try {
    expect(lifecycle.phase).toBe('draining')
    expect(lifecycle.health('running', true, true).live).toBe(false)
  } finally {
    started.resolve()
    await expect(running).rejects.toThrow('worker unavailable')
  }
  expect(calls).toEqual(['start', 'consumer', 'worker'])
})

test('drain waits for routing to release the client before worker shutdown', async () => {
  const { lifecycle, calls, deps } = setup()
  const released = Promise.withResolvers<void>()
  const aborted = Promise.withResolvers<void>()
  deps.align = async (signal) => {
    signal.addEventListener('abort', () => aborted.resolve(), { once: true })
    await released.promise
    calls.push('routing')
    signal.throwIfAborted()
  }
  const running = lifecycle.run(deps)
  lifecycle.drain()
  await aborted.promise
  await Bun.sleep(0)
  expect(calls).toEqual([])
  released.resolve()
  await running
  expect(calls).toEqual(['routing', 'consumer', 'worker'])
})
