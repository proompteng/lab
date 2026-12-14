import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import YAML from 'yaml'
import { workflowCatalog, repoRoot } from '../../ci/generate-observability-workflows'
import { mimirRuleGroup, observabilityDirectory } from './mimir-rules'

const generatedCatalog = workflowCatalog(repoRoot)

describe('CI build observability', () => {
  test('enrolls Bayn validation, every image builder and its reusable workflow callers', () => {
    const catalog: unknown = JSON.parse(
      readFileSync(resolve(repoRoot, 'argocd/applications/observability/ci/workflows.json'), 'utf8'),
    )
    const discovered = Object.keys(generatedCatalog)
    expect(discovered).toContain('bayn-ci.yml')
    expect(discovered).toContain('pull-request.yml')
    expect(discovered).toContain('temporal-worker-images.yml')
    expect(discovered).not.toContain('symphony-build-push.yaml')
    expect(discovered).toContain('arc-runner-build-push.yml')
    expect(discovered).not.toContain('semantic-pull-request.yml')
    expect(catalog).toEqual(generatedCatalog)
  })

  test('keeps the collector on Ryzen without changing its durable Ceph claim', () => {
    const documents = YAML.parseAllDocuments(
      readFileSync(resolve(repoRoot, 'argocd/applications/observability/ci/collector.yaml'), 'utf8'),
    ).map((document) => document.toJSON()) as Array<{
      kind: string
      spec: {
        storageClassName?: string
        resources?: { requests?: { storage?: string } }
        template?: {
          spec?: {
            nodeSelector?: Record<string, string>
            tolerations?: Array<Record<string, string>>
          }
        }
      }
    }>
    const deployment = documents.find((document) => document.kind === 'Deployment')
    const claim = documents.find((document) => document.kind === 'PersistentVolumeClaim')
    expect(deployment?.spec.template?.spec).toMatchObject({
      nodeSelector: { 'kubernetes.io/arch': 'amd64', 'kubernetes.io/hostname': 'talos-192-168-1-194' },
      tolerations: [
        {
          key: 'workload.proompteng.ai/compute-local',
          operator: 'Equal',
          value: 'true',
          effect: 'NoSchedule',
        },
      ],
    })
    expect(claim?.spec).toMatchObject({
      storageClassName: 'rook-ceph-block',
      resources: { requests: { storage: '1Gi' } },
    })
  })

  test('preserves attempt identity, timing and durable delivery behavior', async () => {
    const collectorDirectory = resolve(repoRoot, 'argocd/applications/observability/ci')
    const discover = Bun.spawnSync(
      [
        'python3',
        '-c',
        [
          'import json, unittest',
          'def ids(suite):',
          '    for item in suite:',
          '        if isinstance(item, unittest.TestSuite):',
          '            yield from ids(item)',
          '        else:',
          '            yield item.id()',
          'suite = unittest.defaultTestLoader.discover("argocd/applications/observability/ci", pattern="test_collector.py")',
          'print(json.dumps(sorted(ids(suite))))',
        ].join('\n'),
      ],
      { cwd: repoRoot },
    )
    expect({ exitCode: discover.exitCode, stderr: discover.stderr.toString() }).toEqual({ exitCode: 0, stderr: '' })
    const testIds: unknown = JSON.parse(discover.stdout.toString())
    if (
      !Array.isArray(testIds) ||
      testIds.length === 0 ||
      !testIds.every((id): id is string => typeof id === 'string')
    ) {
      throw new Error('Failed to discover collector unit tests')
    }

    const workers = 4
    const shards = Array.from({ length: workers }, (_, worker) =>
      testIds.filter((_, index) => index % workers === worker),
    ).filter((shard) => shard.length > 0)
    const pythonPath = process.env.PYTHONPATH ? `${collectorDirectory}:${process.env.PYTHONPATH}` : collectorDirectory

    const results = await Promise.all(
      shards.map(async (shard) => {
        const child = Bun.spawn(['python3', '-m', 'unittest', ...shard], {
          cwd: repoRoot,
          env: { ...process.env, PYTHONPATH: pythonPath },
          stdout: 'pipe',
          stderr: 'pipe',
        })
        const [exitCode, output] = await Promise.all([child.exited, new Response(child.stderr).text()])
        const ran = Number(output.match(/Ran (\d+) tests?/)?.[1] ?? 0)
        return { exitCode, ran, expected: shard.length, output }
      }),
    )

    for (const shard of results) {
      expect({ exitCode: shard.exitCode, ran: shard.ran, output: shard.output }).toEqual({
        exitCode: 0,
        ran: shard.expected,
        output: expect.stringMatching(/\nOK\s*$/),
      })
    }
    expect(results.reduce((total, shard) => total + shard.ran, 0)).toBe(testIds.length)
  }, 30_000)

  test('retains static suffixes that distinguish dynamic matrix job names', () => {
    const families = generatedCatalog['kata-firecracker-extension.yaml']
    if (!families) throw new Error('Kata workflow is missing from enrollment')
    const match = (name: string) =>
      families.filter((family) => new RegExp(family.pattern).test(name)).map((family) => family.id)
    expect(match('Build amd64 extension')).toEqual(['build'])
    expect(match('Build cloud-hypervisor installer')).toEqual(['installers'])
  })

  test('evaluates alerts and dashboard queries with native Prometheus', () => {
    const directory = mkdtempSync(resolve(tmpdir(), 'ci-build-promql-'))
    try {
      const groups = ['ci-build-performance.rules', 'mimir-ingestion.rules', 'bayn-cycle-operations.rules']
      writeFileSync(resolve(directory, 'rules.yaml'), YAML.stringify({ groups: groups.map(mimirRuleGroup) }))
      writeFileSync(
        resolve(directory, 'tests.yaml'),
        readFileSync(new URL('tests/ci-build-alerts.yaml', observabilityDirectory), 'utf8'),
      )
      const dashboard = JSON.parse(readFileSync(new URL('ci/dashboard.json', observabilityDirectory), 'utf8')) as {
        panels: { datasource?: { uid?: string }; targets: { expr: string }[] }[]
      }
      const queries = dashboard.panels
        .filter((panel) => panel.datasource?.uid === 'prom')
        .flatMap((panel) => panel.targets)
      expect(queries.length).toBeGreaterThan(0)
      const checks = queries.map(({ expr }, index) => ({
        record: `ci:dashboard_validation_${index}`,
        expr: expr
          .replace(/\$(workflow|architecture|runner_pool|job_role|job_family|event|cache_state)/g, '.*')
          .replace(/\$runner_pod/g, 'test-pod'),
      }))
      writeFileSync(
        resolve(directory, 'dashboard.json'),
        JSON.stringify({ groups: [{ name: 'dashboard', rules: checks }] }),
      )
      for (const args of [
        ['check', 'rules', 'dashboard.json'],
        ['test', 'rules', 'tests.yaml'],
      ]) {
        const result = Bun.spawnSync([process.env.PROMTOOL ?? 'promtool', ...args], { cwd: directory })
        expect({ exitCode: result.exitCode, output: result.stdout.toString() + result.stderr.toString() }).toEqual({
          exitCode: 0,
          output: expect.stringContaining('SUCCESS'),
        })
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }, 30_000)

  test('validates the Alloy scrape configuration with the native collector', () => {
    const result = Bun.spawnSync(
      [
        process.env.ALLOY ?? 'alloy',
        'validate',
        'argocd/applications/observability/cluster-metrics-alloy-config.river',
      ],
      { cwd: repoRoot },
    )
    expect({ exitCode: result.exitCode, error: result.stderr.toString() }).toEqual({ exitCode: 0, error: '' })
  }, 15_000)

  test('exports valid Prometheus metric types and bounded labels', () => {
    const fixture = Bun.spawnSync(
      [
        'python3',
        '-c',
        'import sys; sys.path.insert(0,"argocd/applications/observability/ci"); from collector import Store,job_record,cache_evidence,timestamp; from test_collector import run,job; s=Store(":memory:"); s.discover(run(),timestamp("2026-10-25T12:35:00Z")); s.save_job(job_record(run(),job()),cache_evidence("")); s.finish(run(),[job()]); print(s.render(timestamp("2026-10-25T12:35:00Z")))',
      ],
      { cwd: repoRoot },
    )
    expect(fixture.exitCode).toBe(0)
    const checked = Bun.spawnSync([process.env.PROMTOOL ?? 'promtool', 'check', 'metrics'], { stdin: fixture.stdout })
    expect({ exitCode: checked.exitCode, output: checked.stdout.toString() + checked.stderr.toString() }).toEqual({
      exitCode: 0,
      output: '',
    })
  }, 15_000)
})
