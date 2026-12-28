import { expect, test } from 'bun:test'

import { postgresCloneName } from './postgres-template.test-support'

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
