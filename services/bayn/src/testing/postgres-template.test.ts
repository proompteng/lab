import { expect, onTestFinished, test } from 'bun:test'
import { Effect } from 'effect'

import {
  postgresCloneName,
  type PostgresTestDatabase,
  runPostgresTest,
  withPostgresClone,
} from './postgres-template.test-support'

test('nested PostgreSQL clones stay in the worker cleanup scope', () => {
  const prefix = `bayn_file_${'a'.repeat(32)}_`
  const parent = new URL(`postgresql://127.0.0.1/${prefix}0123456789abcd_test`)
  const template = postgresCloneName(parent)
  const clone = postgresCloneName(new URL(template, parent))
  for (const name of [template, clone]) {
    expect(name).toStartWith(prefix)
    expect(name).toEndWith('_test')
    expect(name.length).toBeLessThanOrEqual(63)
  }
  expect(new Set([parent.pathname.slice(1), template, clone]).size).toBe(3)
})

test('standalone clones have independent names outside the worker cleanup scope', () => {
  for (const name of ['bayn_test', 'bayn_file_local_test', `bayn_file_${'a'.repeat(32)}_other_test`]) {
    expect(postgresCloneName(new URL(`postgresql://localhost/${name}`))).toMatch(/^bayn_[a-f0-9]{32}_test$/)
  }
})

test.each(['success', 'failure'])(
  'timeout retires a pending clone and reports cleanup %s in the hook',
  async (outcome) => {
    const started = Promise.withResolvers<void>()
    const opened = Promise.withResolvers<PostgresTestDatabase>()
    const hook = Promise.withResolvers<() => Promise<void>>()
    const error = new Error('cleanup failed')
    const events: string[] = []
    const template = Promise.resolve({
      clone: () => {
        started.resolve()
        return opened.promise
      },
      dispose: () => Promise.resolve(),
    })
    const program = withPostgresClone(template, () =>
      Effect.sync(() => {
        events.push('used')
      }),
    )
    const body = runPostgresTest(hook.resolve, Effect.andThen(program, program))
    await started.promise
    const cleanup = (await hook.promise)()
    opened.resolve({
      url: 'unused',
      clone: () => opened.promise,
      dispose: async () => {
        events.push('disposed')
        if (outcome === 'failure') throw error
      },
    })
    const [result] = await Promise.allSettled([cleanup])
    expect(result).toEqual(
      outcome === 'failure' ? { status: 'rejected', reason: error } : { status: 'fulfilled', value: undefined },
    )
    expect(events).toEqual(['disposed'])
    await body
  },
)

test('test failures and independent interruptions still reject', async () => {
  const error = new Error('body error')
  const results = await Promise.allSettled([
    runPostgresTest(onTestFinished, Effect.die(error)),
    runPostgresTest(onTestFinished, Effect.interrupt),
  ])
  expect(results).toEqual([
    { status: 'rejected', reason: error },
    { status: 'rejected', reason: expect.any(Error) },
  ])
})
