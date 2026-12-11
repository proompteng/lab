import { expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect } from 'effect'

import { sha256 } from './hash'
import { controlBindingFixture } from './intraday-replay/control-binding.test-support'
import { controlOpeningUsage, runControlOpeningCommand } from './control-opening-command'

const validHash = 'a'.repeat(64)

test('native opening help works without credentials or resource acquisition', async () => {
  const child = Bun.spawn([process.execPath, `${import.meta.dir}/control-opening-command.ts`, '--help'], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  expect(exitCode).toBe(0)
  expect(stdout.trim()).toBe(controlOpeningUsage)
  expect(stdout).toContain('--check')
  expect(stdout).toContain('--output')
  expect(stderr).toBe('')
})

test.each([
  [],
  ['--help', '--output', '/tmp/unused'],
  ['--help', '--check'],
  ['--plan', 'x', '--plan-sha256', 'bad', '--output', 'x'],
  ['--plan', 'x', '--plan-sha256', 'bad', '--check'],
  ['--plan', 'x', '--plan-sha256', validHash],
  ['--plan', 'x', '--plan-sha256', validHash, '--check', '--output', 'out'],
  ['--plan', 'x', '--plan-sha256', validHash, '--output', 'out', '--check'],
  ['--plan', 'x', '--plan-sha256', validHash, '--check', 'extra'],
  ['--check', '--plan', 'x', '--plan-sha256', validHash],
  ['--plan-sha256', validHash, '--plan', 'x', '--check'],
  ['--output', 'out', '--plan', 'x', '--plan-sha256', validHash],
  ['--plan', '', '--plan-sha256', validHash, '--check'],
  ['--plan', '--check', '--plan-sha256', validHash, '--output', 'out'],
])('invalid or reordered opening arguments fail before loading runtime configuration', async (...args) => {
  const exit = await Effect.runPromiseExit(runControlOpeningCommand(args).pipe(Effect.provide(NodeServices.layer)))
  expect(exit._tag).toBe('Failure')
  expect(String(exit)).toContain('Usage: bayn-control-opening')
})

test('--check validates plan sha256 and embedded production build before loading runtime config or touching output', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bayn-control-opening-cli-'))
  try {
    const planPath = join(root, 'plan.json')
    const planText = `${JSON.stringify(controlBindingFixture().plan, null, 2)}\n`
    const planHash = sha256(planText)
    writeFileSync(planPath, planText, 'utf8')

    const hashMismatch = await Effect.runPromiseExit(
      runControlOpeningCommand(['--plan', planPath, '--plan-sha256', '0'.repeat(64), '--check']).pipe(
        Effect.provide(NodeServices.layer),
      ),
    )
    expect(hashMismatch._tag).toBe('Failure')
    expect(String(hashMismatch)).toContain('Frozen plan hash differs')
    expect(readdirSync(root)).toEqual(['plan.json'])

    const missingBuild = await Effect.runPromiseExit(
      runControlOpeningCommand(['--plan', planPath, '--plan-sha256', planHash, '--check']).pipe(
        Effect.provide(NodeServices.layer),
      ),
    )
    expect(missingBuild._tag).toBe('Failure')
    expect(String(missingBuild)).toContain('Opening capture requires the deployed embedded production build')
    expect(readdirSync(root)).toEqual(['plan.json'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
