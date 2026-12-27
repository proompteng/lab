import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'bun:test'

test('bundled daily sleeves uses HTTPS_PROXY and respects NO_PROXY after loading Undici', () => {
  const directory = mkdtempSync(join(tmpdir(), 'bayn-sleeves-proxy-'))
  try {
    const bundle = join(directory, 'probe.mjs')
    const built = Bun.spawnSync([
      'bun',
      'build',
      join(import.meta.dir, 'proxy-node.test-support.ts'),
      '--target=node',
      '--external',
      'tigerbeetle-node',
      '--external',
      '@platformatic/kafka',
      '--outfile',
      bundle,
    ])
    expect(built.exitCode, built.stderr.toString()).toBe(0)
    const result = Bun.spawnSync(['node', bundle], {
      env: { PATH: process.env['PATH'], NODE_USE_ENV_PROXY: '1' },
      timeout: 10000,
    })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}, 15000)
