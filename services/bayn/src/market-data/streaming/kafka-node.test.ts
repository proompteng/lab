import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'

let builtDirectory = ''
const builtEntrypoints = new Map<string, string>()

beforeAll(async () => {
  builtDirectory = await mkdtemp(join(import.meta.dir, '.node-kafka-builds-'))
  const targets = [
    ['scheduling', '../../testing/kafka-scheduling-node.mjs', 'kafka-scheduling-node.js'],
    ['transport', '../../testing/kafka-transport-node.mjs', 'kafka-transport-node.js'],
    ['sasl-integration', '../../testing/kafka-sasl-integration-node.mjs', 'kafka-sasl-integration-node.js'],
  ] as const
  const results = await Promise.all(
    targets.map(async ([key, relPath, outName]) => {
      const outdir = join(builtDirectory, key)
      const built = await Bun.build({
        entrypoints: [join(import.meta.dir, relPath)],
        target: 'node',
        outdir,
        external: ['@platformatic/kafka'],
      })
      expect(built.success).toBe(true)
      return [key, join(outdir, outName)] as const
    }),
  )
  for (const [key, path] of results) builtEntrypoints.set(key, path)
})

afterAll(async () => {
  if (builtDirectory !== '') await rm(builtDirectory, { recursive: true, force: true })
})

const getBuilt = (key: string) => {
  const path = builtEntrypoints.get(key)
  if (path === undefined) throw new Error(`Missing prebuilt Kafka fixture: ${key}`)
  return path
}

test.each(['drain', 'interrupt', 'invalid', 'close'])(
  'real Kafka response expansion is bounded: %s',
  async (mode) => {
    const process = Bun.spawn(['node', join(import.meta.dir, '../../testing/kafka-backpressure-node.mjs'), mode], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [exit, stdout, stderr] = await Promise.all([
      process.exited,
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
    ])
    expect({ exit, stderr }).toEqual({ exit: 0, stderr: '' })
    expect(stdout).toContain(`${mode}: bounded real Kafka stream preserved offsets and released its response`)
  },
  10_000,
)

test.each(['drain', 'invalidate', 'interrupt'])(
  'Node services I/O during continuously ready Kafka consumption: %s',
  async (mode) => {
    const process = Bun.spawn(['node', getBuilt('scheduling'), mode], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [exit, stdout, stderr] = await Promise.all([
      process.exited,
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
    ])
    expect({ exit, stderr }).toEqual({ exit: 0, stderr: '' })
    expect(stdout).toContain(`${mode}: Node I/O serviced during consumption`)
  },
  10_000,
)

test.each([
  'late',
  'construct',
  'closed',
  'shutdown',
  'payloads',
  'ta-signals-base64',
  'coordinator-close',
  'coordinator-fatal-close',
])(
  'Node owns real Kafka streams during %s',
  async (mode) => {
    const process = Bun.spawn(['node', getBuilt('transport'), mode], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [exit, stdout, stderr] = await Promise.all([
      process.exited,
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
    ])
    expect({ exit, stderr }).toEqual({ exit: 0, stderr: '' })
    expect(stdout).toContain(`${mode}: Kafka stream owned and closed without an unhandled error`)
  },
  10_000,
)

test(
  'Node runs mixed IEX + optional SPY + crypto + TA native capture and restart without network calls',
  async () => {
    const process = Bun.spawn(['node', getBuilt('transport'), 'ta-signals-mixed-restart'], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [exit, stdout, stderr] = await Promise.all([
      process.exited,
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
    ])
    expect({ exit, stderr }).toEqual({ exit: 0, stderr: '' })
    expect(stdout).toContain('ta-signals-mixed-restart: Kafka stream owned and closed without an unhandled error')
  },
  15_000,
)

test.each(['fin-apiversions', 'auth-fail-rst', 'handshake-fail-rst', 'connect-timeout'])(
  'Node rejects a Kafka socket closure during SASL setup without an unhandled error: %s',
  async (mode) => {
    const process = Bun.spawn(['node', join(import.meta.dir, '../../testing/kafka-sasl-close-node.mjs'), mode], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [exit, stdout, stderr] = await Promise.all([
      process.exited,
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
    ])
    expect({ exit, stderr }).toEqual({ exit: 0, stderr: '' })
    expect(stdout).toContain(`${mode}: Kafka socket closed during SASL setup`)
  },
  10_000,
)

test.each(['fin-apiversions', 'auth-fail-rst'])(
  'Node recovers a real local Kafka SCRAM-SHA-512 projection after SASL disconnect: %s',
  async (mode) => {
    const process = Bun.spawn(['node', getBuilt('sasl-integration'), mode], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [exit, stdout, stderr] = await Promise.all([
      process.exited,
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
    ])
    expect({ exit, stderr }).toEqual({ exit: 0, stderr: '' })
    expect(stdout).toContain(`${mode}: Kafka SCRAM-SHA-512 reconnect recovered and consumed`)
  },
  15_000,
)
