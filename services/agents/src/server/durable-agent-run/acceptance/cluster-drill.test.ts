import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, onTestFinished, vi } from 'vitest'

import { validateExecutionConfig } from '../launch'
import {
  buildIsolatedClusterDrillManifests,
  buildIsolatedClusterDrillPlan,
  CLUSTER_DRILL_LABEL_KEY,
  CLUSTER_DRILL_LABEL_VALUE,
  CLUSTER_DRILL_OPT_IN_SENTINEL,
  runOptInIsolatedClusterDrill,
  validateClusterDrillOptIn,
} from './cluster-drill'

describe('durable AgentRun acceptance: opt-in isolated cluster drill contract (no live cluster calls)', () => {
  it('fails closed when opt-in sentinel, isolated namespace, context, or external output dir are missing or unsafe', async () => {
    const safeOut = await mkdtemp(join(tmpdir(), 'durable-drill-out-'))
    onTestFinished(() => rm(safeOut, { recursive: true, force: true }))
    const checkoutRoot = '/workspace/lab'

    // Disabled by default (no opt-in).
    expect(() => validateClusterDrillOptIn({}, { checkoutRoot })).toThrow(/Opt-in cluster drill is disabled/)

    // Protected production namespaces are strictly rejected.
    for (const forbidden of ['agents', 'restate', 'argocd', 'kube-system', 'rook-ceph', 'default']) {
      expect(() =>
        validateClusterDrillOptIn(
          {
            AGENTS_DURABLE_CLUSTER_DRILL_OPT_IN: CLUSTER_DRILL_OPT_IN_SENTINEL,
            AGENTS_DURABLE_CLUSTER_DRILL_CONTEXT: 'kind-isolated',
            AGENTS_DURABLE_CLUSTER_DRILL_NAMESPACE: forbidden,
            AGENTS_DURABLE_CLUSTER_DRILL_OUTPUT_DIR: safeOut,
          },
          { checkoutRoot },
        ),
      ).toThrow(/protected namespace/i)
    }

    // Arbitrary non-prefixed namespace is rejected.
    expect(() =>
      validateClusterDrillOptIn(
        {
          AGENTS_DURABLE_CLUSTER_DRILL_OPT_IN: CLUSTER_DRILL_OPT_IN_SENTINEL,
          AGENTS_DURABLE_CLUSTER_DRILL_CONTEXT: 'kind-isolated',
          AGENTS_DURABLE_CLUSTER_DRILL_NAMESPACE: 'staging-agents',
          AGENTS_DURABLE_CLUSTER_DRILL_OUTPUT_DIR: safeOut,
        },
        { checkoutRoot },
      ),
    ).toThrow(/agents-durable-drill-/)

    // Output directory inside git checkout is rejected.
    expect(() =>
      validateClusterDrillOptIn(
        {
          AGENTS_DURABLE_CLUSTER_DRILL_OPT_IN: CLUSTER_DRILL_OPT_IN_SENTINEL,
          AGENTS_DURABLE_CLUSTER_DRILL_CONTEXT: 'kind-isolated',
          AGENTS_DURABLE_CLUSTER_DRILL_NAMESPACE: 'agents-durable-drill-01',
          AGENTS_DURABLE_CLUSTER_DRILL_OUTPUT_DIR: '/workspace/lab/tmp-drill',
        },
        { checkoutRoot },
      ),
    ).toThrow(/outside the git checkout/i)

    // Duplicate provider agents are rejected.
    expect(() =>
      validateClusterDrillOptIn(
        {
          AGENTS_DURABLE_CLUSTER_DRILL_OPT_IN: CLUSTER_DRILL_OPT_IN_SENTINEL,
          AGENTS_DURABLE_CLUSTER_DRILL_CONTEXT: 'kind-isolated',
          AGENTS_DURABLE_CLUSTER_DRILL_NAMESPACE: 'agents-durable-drill-01',
          AGENTS_DURABLE_CLUSTER_DRILL_PRIMARY_AGENT: 'codex-agent',
          AGENTS_DURABLE_CLUSTER_DRILL_SECONDARY_AGENT: 'codex-agent',
          AGENTS_DURABLE_CLUSTER_DRILL_OUTPUT_DIR: safeOut,
        },
        { checkoutRoot },
      ),
    ).toThrow(/two distinct provider agents/i)
  })

  it('builds valid two-provider manifests, keeps eviction opt-in, and records SHA-256 evidence outside checkout', async () => {
    const safeOut = await mkdtemp(join(tmpdir(), 'durable-drill-run-'))
    onTestFinished(() => rm(safeOut, { recursive: true, force: true }))

    const configNoDisruption = validateClusterDrillOptIn(
      {
        AGENTS_DURABLE_CLUSTER_DRILL_OPT_IN: CLUSTER_DRILL_OPT_IN_SENTINEL,
        AGENTS_DURABLE_CLUSTER_DRILL_CONTEXT: 'kind-isolated-drill',
        AGENTS_DURABLE_CLUSTER_DRILL_NAMESPACE: 'agents-durable-drill-smoke',
        AGENTS_DURABLE_CLUSTER_DRILL_OUTPUT_DIR: safeOut,
      },
      { checkoutRoot: '/workspace/lab' },
    )

    const manifests = buildIsolatedClusterDrillManifests(configNoDisruption)
    expect(manifests.primaryRun.metadata.namespace).toBe('agents-durable-drill-smoke')
    expect(manifests.primaryRun.metadata.labels[CLUSTER_DRILL_LABEL_KEY]).toBe(CLUSTER_DRILL_LABEL_VALUE)
    expect(manifests.secondaryRun.metadata.name).toMatch(/^agy-ultra-/)
    expect(
      validateExecutionConfig({
        runtimeType: manifests.primaryRun.spec.runtime.type,
        runtimeConfig: manifests.primaryRun.spec.runtime.config,
      }),
    ).toBe(true)

    // Without ALLOW_DISRUPTION, zero disruptive steps exist in the plan.
    const safePlan = buildIsolatedClusterDrillPlan(configNoDisruption)
    expect(safePlan.some((step) => step.disruptive)).toBe(false)
    for (const step of safePlan) {
      expect(step.args).toContain('--context')
      expect(step.args).toContain('kind-isolated-drill')
    }

    // With ALLOW_DISRUPTION=true, only the isolated drill namespace pod eviction step is included —
    // never touching production agents/restate pods.
    const configWithEviction = validateClusterDrillOptIn(
      {
        AGENTS_DURABLE_CLUSTER_DRILL_OPT_IN: CLUSTER_DRILL_OPT_IN_SENTINEL,
        AGENTS_DURABLE_CLUSTER_DRILL_CONTEXT: 'kind-isolated-drill',
        AGENTS_DURABLE_CLUSTER_DRILL_NAMESPACE: 'agents-durable-drill-smoke',
        AGENTS_DURABLE_CLUSTER_DRILL_ALLOW_DISRUPTION: 'true',
        AGENTS_DURABLE_CLUSTER_DRILL_OUTPUT_DIR: safeOut,
      },
      { checkoutRoot: '/workspace/lab' },
    )
    const evictionPlan = buildIsolatedClusterDrillPlan(configWithEviction)
    const disruptiveSteps = evictionPlan.filter((step) => step.disruptive)
    expect(disruptiveSteps).toHaveLength(1)
    expect(disruptiveSteps[0]!.args).toContain('agents-durable-drill-smoke')
    expect(disruptiveSteps[0]!.args.join(' ')).not.toContain('restate-0')
    expect(disruptiveSteps[0]!.args.join(' ')).not.toContain('deployment/agents')

    // Execute against an isolated local stub executor (no live cluster calls!) and verify evidence + cleanup on failure.
    const executor = vi.fn(async (_cmd: string, _args: string[]) => ({
      exitCode: 0,
      stdout: '{"ok":true}\n',
      stderr: '',
    }))
    const evidence = await runOptInIsolatedClusterDrill(
      configWithEviction,
      executor,
      () => new Date('2026-12-13T21:30:00Z'),
    )
    expect(evidence.passed).toBe(true)
    expect(evidence.manifestSha256).toMatch(/^[a-f0-9]{64}$/)
    expect(evidence.steps).toHaveLength(evictionPlan.length)
    expect(JSON.parse(await readFile(join(safeOut, 'evidence.json'), 'utf8'))).toEqual(evidence)

    // Failure mid-drill still triggers isolated drill namespace cleanup automatically.
    const failingExecutor = vi
      .fn()
      .mockResolvedValueOnce({ exitCode: 0, stdout: 'ok', stderr: '' })
      .mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: 'not ready' })
      .mockResolvedValueOnce({ exitCode: 0, stdout: 'namespace deleted', stderr: '' })
    const failedEvidence = await runOptInIsolatedClusterDrill(
      configNoDisruption,
      failingExecutor,
      () => new Date('2026-12-13T21:31:00Z'),
    )
    expect(failedEvidence.passed).toBe(false)
    expect(failedEvidence.steps.at(-1)?.phase).toBe('cleanup')
  })
})
