import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, it, vi } from 'vitest'

import { probeArgs } from './tools/introspection'
import { ontologyKnowledge } from './tools/ontology'

it('uses the named container and fixed column lookup without querying application rows', () => {
  const target = { namespace: 'agents', pod: 'db-1', container: 'postgres' }
  const args = probeArgs({ ...target, executables: ['sh', 'absent-example-tool'] })
  expect(args.slice(0, 7)).toEqual(['-n', 'agents', 'exec', 'db-1', '-c', 'postgres', '--'])
  expect(execFileSync('sh', args.slice(8), { encoding: 'utf8' })).toBe('sh\n')
  const sql = probeArgs({ ...target, postgres: { database: 'agents', schema: 'agents_audit', table: 'events' } })
  expect(sql.slice(7, 10)).toEqual(['psql', '-X', '-w'])
  expect(sql.at(-1)).toContain(
    "FROM information_schema.columns WHERE table_schema = 'agents_audit' AND table_name = 'events'",
  )
})

it('distinguishes scheduled knowledge from a successful publication by this CronJob', async () => {
  const bundle = 'agents-auto-ontology-knowledge-kth666t566'
  const spec = (name: string) => ({ template: { spec: { volumes: [{ name: 'knowledge', configMap: { name } }] } } })
  const job = (uid: string, name: string) => ({
    metadata: { ownerReferences: [{ controller: true, uid }] },
    spec: spec(name),
    status: { completionTime: '2026-12-20T07:15:04Z' },
  })
  const items = [job('other', bundle), job('current', bundle + 'x')]
  const data = JSON.stringify({
    dataSource: 'agents-db-next',
    ruleTag: 'agents canonical rule',
    rules: [{ name: 'rule', description: 'guidance' }],
    customAnalyses: [{ name: 'taxonomy', sql: 'private' }],
  })
  const get = async (kind: string) =>
    kind === 'cronjob'
      ? { metadata: { uid: 'current' }, spec: { jobTemplate: { spec: spec(bundle) } } }
      : { data: { 'agents-knowledge.json': data } }
  const kube = { get, list: async () => ({ items }) }
  const health = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 }))
  const pending = await ontologyKnowledge(kube, health)
  expect(pending).toMatchObject({ gatewayHealthy: false, currentBundleSynced: false, analyses: ['taxonomy'] })
  expect(JSON.stringify(pending)).not.toContain('private')
  items[1] = job('current', bundle)
  health.mockResolvedValue(new Response(null))
  expect(await ontologyKnowledge(kube, health)).toMatchObject({ currentBundleSynced: true, gatewayHealthy: true })
})

it('locates stale patch context in the original file and leaves a failed update untouched', () => {
  const root = mkdtempSync(join(tmpdir(), 'patch-hint-'))
  try {
    const path = join(root, 'file')
    const initial = 'other\n'.repeat(90) + 'anchor\nactual\n'
    writeFileSync(path, initial)
    const script = fileURLToPath(new URL('../../../scripts/apply_patch.py', import.meta.url))
    expect(() =>
      execFileSync('python3', [script], {
        cwd: root,
        stdio: 'pipe',
        input: '*** Begin Patch\n*** Update File: file\n@@\n anchor\n-stale\n+changed\n*** End Patch\n',
      }),
    ).toThrow(/read_file startLine=86 endLine=165/)
    expect(readFileSync(path, 'utf8')).toBe(initial)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
