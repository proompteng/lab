import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'bun:test'
import v39 from '../src/jev/fixtures/retained-v39/index.json'

test('production Node services do not start the separate activation command', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bayn-service-startup-'))
  try {
    await symlink(join(import.meta.dir, '../node_modules'), join(directory, 'node_modules'), 'dir')
    const built = await Bun.build({
      entrypoints: [
        join(import.meta.dir, '../src/index.ts'),
        join(import.meta.dir, '../src/restate/restate-execution-server.ts'),
        join(import.meta.dir, '../src/restate/restate-execution-activate.ts'),
      ],
      target: 'node',
      outdir: directory,
      naming: '[name].mjs',
      external: ['tigerbeetle-node', '@platformatic/kafka'],
    })
    if (!built.success) throw new AggregateError(built.logs, 'Service startup verifier did not compile')
    for (const name of ['index', 'restate-execution-server']) {
      const child = Bun.spawn(['node', join(directory, `${name}.mjs`)], {
        env: { PATH: process.env['PATH'] },
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 10_000,
        killSignal: 'SIGKILL',
      })
      try {
        const [exitCode, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ])
        const output = stdout + stderr
        expect(exitCode).toBe(1)
        expect(output).toContain('ConfigError')
        expect(output).not.toContain('BAYN_EXECUTION_ACTIVATION_ATTEMPT_ID')
        expect(output).not.toContain('BAYN_EXECUTION_ACTIVATION_GENERATION')
      } finally {
        if (child.exitCode === null) child.kill('SIGKILL')
        await child.exited
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)

test('production Nix Node replays original v38 and v39 entry and exit bytes through retained financial readers', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bayn-retained-jev-node-'))
  const sources = join(import.meta.dir, '../src/jev')
  const fixtures = join(sources, 'fixtures/retained-v38')
  try {
    const built = await Bun.build({
      entrypoints: [join(sources, 'retained-jev-node.test-support.ts')],
      target: 'node',
      outdir: directory,
      naming: 'verify.mjs',
      external: ['tigerbeetle-node', '@platformatic/kafka'],
    })
    if (!built.success) throw new AggregateError(built.logs, 'Retained Node verifier did not compile')
    const child = Bun.spawn(
      [
        'node',
        join(directory, 'verify.mjs'),
        join(fixtures, 'node-entry-equity.json.gz'),
        join(fixtures, 'node-exit-equity.json.gz'),
        join(fixtures, 'node-entry-ablation.json.gz'),
        join(fixtures, 'entry-momentum-document.json.gz'),
        join(fixtures, 'node-exit-ablation.json.gz'),
        join(fixtures, 'node-exit-momentum.json.gz'),
        join(fixtures, 'entry-crypto-node.json.gz'),
        ...v39.cases.map((golden) => join(sources, 'fixtures/retained-v39', golden.file)),
      ],
      // Two retained generations share twice the original v38 replay budget.
      { stdout: 'pipe', stderr: 'pipe', timeout: 60_000, killSignal: 'SIGKILL' },
    )
    try {
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' })
      const proof: unknown = JSON.parse(stdout)
      expect(proof).toMatchObject({ status: 'VERIFIED', caseCount: 14 })
      process.stdout.write(`Retained Jev production runtime: ${stdout}\n`)
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL')
      await child.exited
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 75_000)

test('Node reproduces Bun v48 decisions, including native charts, paired targets, log1p catch-up, stream continuity and protection', async () => {
  const { acknowledgment, initialNames, stamp, v48Cut, holdingCut, runCut, prepare } =
    await import('../src/jev/v48.test-support')
  const logRatioCut = (() => {
    const cut = v48Cut(14, 1, -1)
    const first = cut.source.five['SMH']![0]!
    return {
      ...cut,
      source: {
        ...cut.source,
        five: {
          ...cut.source.five,
          SMH: [
            { ...first, open: 103.164, high: 103.2, low: 100.5, close: 100.548, vwap: 101.5 },
            cut.source.five['SMH']![1]!,
            { ...cut.source.five['SMH']![2]!, open: 100.6, high: 100.65, low: 100.5, close: 100.548, vwap: 100.55 },
          ],
        },
      },
    }
  })()
  const rotatedCut = (() => {
    const cut = v48Cut(5, 9)
    const openAt = cut.source.calendar.regularOpenAt
    const step0 = acknowledgment(initialNames, openAt, { connectionId: 'iex-conn-1', sequence: 1, requestedAt: openAt })
    const released = initialNames.filter((s) => s !== 'PLTR')
    const step1 = acknowledgment(released, stamp(openAt, 1, 80), {
      connectionId: 'iex-conn-1',
      sequence: 2,
      requestedAt: stamp(openAt, 1, 50),
    })
    const step2 = acknowledgment([...released, 'AMD'], stamp(openAt, 1, 100), {
      connectionId: 'iex-conn-1',
      sequence: 3,
      requestedAt: stamp(openAt, 1, 80),
    })
    return {
      ...cut,
      subscriptions: cut.subscriptions.map((_, i) => (i === 0 ? [step0] : i === 1 ? [step1, step2] : [step2])),
    }
  })()
  const records = []
  for (const cut of [{ ...v48Cut(), chartSymbol: 'AMD' }, logRatioCut, v48Cut(1, 9), rotatedCut, holdingCut()]) {
    const { document, cutHash } = prepare(cut)
    const result = await runCut(cut)
    records.push({ document, cutHash, ...result })
  }
  expect(records.map((r) => r.decision.status)).toEqual(['admitted', 'admitted', 'admitted', 'admitted', 'manage'])
  const directory = await mkdtemp(join(tmpdir(), 'bayn-v48-node-'))
  try {
    await symlink(join(import.meta.dir, '../node_modules'), join(directory, 'node_modules'), 'dir')
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, '../src/jev/v48-node.test-support.ts')],
      target: 'node',
      outdir: directory,
      naming: 'replay.mjs',
      external: ['tigerbeetle-node', '@platformatic/kafka'],
    })
    if (!built.success) throw new AggregateError(built.logs, 'Cannot compile v48 Node verifier')
    const child = Bun.spawn(['node', join(directory, 'replay.mjs')], {
      env: { PATH: process.env['PATH'] },
      stdin: Buffer.from(JSON.stringify(records)),
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 20000,
      killSignal: 'SIGKILL',
    })
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(code, err.slice(-1500)).toBe(0)
    expect(out.trim().split('\n')).toEqual(records.map((r) => r.decisionHash))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)
