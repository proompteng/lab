import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeHttpClient, NodeServices } from '@effect/platform-node'
import { Effect, Layer, Result, Sink, Stdio, Stream } from 'effect'

import { researchCommand, researchCommandUsage } from './research-command'
import { hashResearch } from './research-inference/contract'
import { editorFixture } from './research-inference/test-support'

const runWithCapturedStdout = async (args: readonly string[]) => {
  const chunks: Uint8Array[] = []
  const stdio = Layer.succeed(
    Stdio.Stdio,
    Stdio.make({
      args: Effect.succeed([]),
      stdin: Stream.empty,
      stderr: () => Sink.drain,
      stdout: () =>
        Sink.forEach((chunk: string | Uint8Array) =>
          Effect.sync(() => {
            chunks.push(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk)
          }),
        ),
    }),
  )
  const layer = Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerNodeHttp, stdio)
  const outcome = await Effect.runPromise(researchCommand(args).pipe(Effect.provide(layer), Effect.result))
  return { outcome, stdout: Buffer.concat(chunks).toString('utf8') }
}

describe('researchCommand', () => {
  test('prints usage for --help and rejects malformed arguments', async () => {
    const help = await runWithCapturedStdout(['--help'])
    expect(Result.isSuccess(help.outcome)).toBe(true)
    expect(help.stdout).toBe(`${researchCommandUsage}\n`)

    const invalid = await runWithCapturedStdout(['--validate'])
    expect(Result.isFailure(invalid.outcome)).toBe(true)
  })

  test('reports explicit costCoverage during --validate without dispatching inference', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'bayn-research-cmd-'))
    try {
      const priced = editorFixture()
      const pricedPath = join(directory, 'priced.json')
      writeFileSync(pricedPath, JSON.stringify(priced))
      const pricedResult = await runWithCapturedStdout(['--validate', pricedPath])
      expect(Result.isSuccess(pricedResult.outcome)).toBe(true)
      expect(JSON.parse(pricedResult.stdout)).toEqual({
        runId: Result.getOrThrow(hashResearch(priced)),
        costCoverage: 'ALLOCATED_ESTIMATE',
        qualification: 'UNQUALIFIED',
      })

      const unpriced = { ...priced, costBasis: null }
      const unpricedPath = join(directory, 'unpriced.json')
      writeFileSync(unpricedPath, JSON.stringify(unpriced))
      const unpricedResult = await runWithCapturedStdout(['--validate', unpricedPath])
      expect(Result.isSuccess(unpricedResult.outcome)).toBe(true)
      expect(JSON.parse(unpricedResult.stdout)).toEqual({
        runId: Result.getOrThrow(hashResearch(unpriced)),
        costCoverage: 'UNKNOWN',
        qualification: 'UNQUALIFIED',
      })
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
