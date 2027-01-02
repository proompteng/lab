import { expect, test } from 'bun:test'

test('PostgreSQL trace targets match deadline sockets and URL startup identity', async () => {
  const child = Bun.spawn(['bun', `${import.meta.dir}/postgres-client.test-support.ts`], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' })
  const line = stdout.split('\n').find((value) => value.startsWith('POSTGRES_SOCKET_RESULT='))
  if (line === undefined) throw new Error(`PostgreSQL socket worker returned no result: ${stdout}`)
  expect(JSON.parse(line.slice('POSTGRES_SOCKET_RESULT='.length))).toEqual({
    cases: [
      'tcp',
      'long-budget',
      'short-blackhole-budget',
      'tls',
      'tls-servername',
      'unix',
      'target-overrides',
      'encoded-target',
    ],
    sockets: 16,
    sharedPoolSummary: {
      createdPools: 2,
      rwApplicationName: 'bayn-exec-rw',
      rwMaxConnections: 8,
      roApplicationName: 'bayn-exec-ro',
      roMaxConnections: 4,
      roOptions: '-c statement_timeout=25000 -c default_transaction_read_only=on',
    },
  })
})
