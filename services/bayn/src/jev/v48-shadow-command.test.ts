import { expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { ConfigProvider, Effect, Result, Sink, Stdio, Stream } from 'effect'
import { runControlStudyCommand } from '../control-study-command'
import { v48DeterministicCoreIdentity } from './protocol'
import { makeV48FeedBridge } from './v48-shadow-command'
import { acknowledgment, v48Cut, openFor, runCut } from './v48.test-support'

const io = (lines: string[], input: string[] = []) =>
  Stdio.layerTest({
    stdin: Stream.make(new TextEncoder().encode(input.join('\n') + '\n')),
    stdout: () =>
      Sink.forEach((chunk: string | Uint8Array) =>
        Effect.sync(() => {
          lines.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk))
        }),
      ),
  })

test('control-study identity is compiled and provider-free; cut without explicit opt-in is rejected before any configuration read', async () => {
  const output: string[] = []
  const command = (args: string[]) =>
    Effect.runPromise(
      runControlStudyCommand(['--v48-shadow', ...args]).pipe(
        Effect.result,
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.make(() => Effect.die('No configuration expected')),
        ),
        Effect.provide(io(output)),
        Effect.provide(NodeServices.layer),
      ),
    )
  expect(Result.isSuccess(await command(['--identity']))).toBe(true)
  expect(output).toEqual([JSON.stringify(v48DeterministicCoreIdentity) + '\n'])
  for (const args of [
    ['--cut', 'path'],
    ['--cut', 'path', '--live'],
    ['--cut', 'path', '--allow-jev', '--paper'],
    ['--replay', '2026-11-27', '390'],
    ['--replay', '2026-02-30', '1'],
  ])
    expect(Result.isFailure(await command(args))).toBe(true)
})

test('the isolated feed bridge sends only ordered IEX channel changes and an open read, never expected answers', async () => {
  const cut = v48Cut()
  const reference = await runCut(cut)
  const open = openFor(cut)
  const input = [...reference.decision.changes.map((c) => acknowledgment(c.expected, cut.source.observedAt)), open]
  const output: string[] = []
  await Effect.runPromise(
    Effect.gen(function* () {
      const bridge = yield* makeV48FeedBridge
      for (const [i, change] of reference.decision.changes.entries())
        expect(yield* bridge.change(change)).toEqual(input[i])
      expect(yield* bridge.readOpen(['AMD'])).toEqual(open)
      expect(yield* bridge.readOpen(['AMD'])).toBeNull()
    }).pipe(
      Effect.scoped,
      Effect.provide(
        io(
          output,
          input.map((row) => JSON.stringify(row)),
        ),
      ),
    ),
  )
  expect(output).toEqual([
    ...reference.decision.changes.map(
      ({ action, bars, quotes, trades }) => JSON.stringify({ action, bars, quotes, trades }) + '\n',
    ),
    '{"action":"read_open","symbols":["AMD"]}\n',
    '{"action":"read_open","symbols":["AMD"]}\n',
  ])
})
