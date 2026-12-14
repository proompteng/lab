import { expect, test } from 'bun:test'

const script = import.meta.dir + '/alpha14-inputs.ts'

const run = (endpoint: string, ...args: string[]) =>
  Bun.spawnSync([process.execPath, '--no-install', script, ...args], {
    env: { AGENTS_ARTIFACTS_ENDPOINT: endpoint },
    stdout: 'pipe',
    stderr: 'pipe',
  })

test('ALPHA-58 archive preflight accepts Galactic without downloading a tape', () => {
  const result = run('http://rook-ceph-rgw-objectstore.rook-ceph.svc:80', 'alpha58-preflight')
  expect(result.exitCode).toBe(0)
})

test('ALPHA-58 archive export rejects non-Galactic before opening a tape', () => {
  const result = run('https://not-galactic.invalid', 'alpha58-holdout', 'unused.json.gz')
  expect(result.exitCode).toBe(1)
  expect(result.stdout.toString() + result.stderr.toString()).toContain(
    'ALPHA-58 holdout export is restricted to Galactic',
  )
})
