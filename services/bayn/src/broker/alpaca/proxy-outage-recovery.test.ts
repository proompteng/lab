import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Production uses Node; Bun substitutes an incomplete built-in Undici ProxyAgent.
test('Alpaca proxy CONNECT 503 failure/restore and blackhole recovery under Node', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bayn-alpaca-proxy-'))
  try {
    const build = await Bun.build({
      entrypoints: [new URL('./proxy-outage-recovery.test-support.ts', import.meta.url).pathname],
      outdir: directory,
      target: 'node',
    })
    if (!build.success) throw new AggregateError(build.logs, 'Alpaca proxy outage proof did not compile')
    const child = Bun.spawn(
      ['node', '--test', '--test-reporter=tap', join(directory, 'proxy-outage-recovery.test-support.js')],
      {
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    if (code !== 0) throw new Error(`Alpaca proxy outage proof failed:\n${stdout}\n${stderr}`)
    expect(stdout).toContain('# pass 1')
    expect(stdout).toContain('# fail 0')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 25_000)
