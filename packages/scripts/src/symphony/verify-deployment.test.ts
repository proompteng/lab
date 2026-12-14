import { describe, expect, it } from 'bun:test'

import {
  assertKargoDeliveryClean,
  assertPrunedPvcOnlyApp,
  findSymphonyKsmMetrics,
  parseArgs,
  verifyRetirement,
  type ArgoApplicationObject,
  type ArgoApplicationResource,
  type CommandResult,
} from './verify-deployment'

const ok = (stdout: string): CommandResult => ({ stdout, stderr: '', exitCode: 0 })
const notFound = (name: string): CommandResult => ({
  stdout: '',
  stderr: `Error from server (NotFound): "${name}" not found`,
  exitCode: 1,
})

const healthyApp = (
  name: string,
  revision: string,
  resources: ArgoApplicationResource[] = [],
  targetRevision = 'main',
): ArgoApplicationObject => ({
  metadata: { name },
  spec: { source: { targetRevision } },
  status: {
    sync: { status: 'Synced', revision },
    health: { status: 'Healthy' },
    resources,
  },
})

describe('Symphony retirement verifier', () => {
  it('parses CLI arguments and rejects invalid modes', () => {
    expect(parseArgs(['--mode', 'retired', '--expected-revision', 'a'.repeat(40), '--attempts', '3'])).toEqual({
      mode: 'retired',
      expectedRevision: 'a'.repeat(40),
      attempts: 3,
    })
    expect(() => parseArgs(['--mode', 'invalid'])).toThrow("Invalid --mode 'invalid'")
  })

  it('requires pruned applications to track main or kargo/symphony and manage only their protected PVC', () => {
    const valid = healthyApp(
      'symphony',
      '1'.repeat(40),
      [
        {
          kind: 'PersistentVolumeClaim',
          name: 'symphony-workspace',
          namespace: 'jangar',
          status: 'Synced',
          health: { status: 'Healthy' },
        },
      ],
      'kargo/symphony',
    )
    expect(
      assertPrunedPvcOnlyApp(valid, {
        appName: 'symphony',
        pvcName: 'symphony-workspace',
        namespace: 'jangar',
      }),
    ).toMatchObject({
      syncStatus: 'Synced',
      healthStatus: 'Healthy',
      targetRevision: 'kargo/symphony',
      pvcStatus: 'Synced/Healthy',
    })

    const stillHasDeployment = healthyApp('symphony', '1'.repeat(40), [
      {
        kind: 'PersistentVolumeClaim',
        name: 'symphony-workspace',
        namespace: 'jangar',
        status: 'Synced',
        health: { status: 'Healthy' },
      },
      { kind: 'Deployment', name: 'symphony', namespace: 'jangar', status: 'Synced', health: { status: 'Healthy' } },
    ])
    expect(() =>
      assertPrunedPvcOnlyApp(stillHasDeployment, {
        appName: 'symphony',
        pvcName: 'symphony-workspace',
        namespace: 'jangar',
      }),
    ).toThrow('expected exactly 1 managed resource')
  })

  it('rejects lingering Symphony resources in kargo-delivery', () => {
    expect(() =>
      assertKargoDeliveryClean(
        healthyApp('kargo-delivery', '1'.repeat(40), [
          { kind: 'Stage', namespace: 'symphony-release', name: 'symphony' },
        ]),
      ),
    ).toThrow('still manages Symphony resources')
  })

  it('filters kube-state-metrics series appropriately when Argo history is allowed vs disallowed', () => {
    const metrics = [
      '# HELP kube_service_info info',
      'kube_argocd_application_deployment_history_info{application="symphony",namespace="argocd"} 1',
      'kube_service_info{namespace="jangar",service="jangar"} 1',
    ].join('\n')
    expect(findSymphonyKsmMetrics(metrics, true)).toEqual([])
    expect(findSymphonyKsmMetrics(metrics, false)).toHaveLength(1)
  })

  it('verifies full retired mode cleanly when all Symphony workloads, apps, DNS, rules, and metrics are gone', async () => {
    const rev = 'a'.repeat(40)
    const report = await verifyRetirement(
      { mode: 'retired', expectedRevision: rev, attempts: 1, intervalSeconds: 0 },
      {
        ensureCli: () => {},
        sleepFn: async () => {},
        lookupFn: async () => {
          const err = new Error('not found') as NodeJS.ErrnoException
          err.code = 'ENOTFOUND'
          throw err
        },
        fetchFn: (async (url: string | URL) => {
          if (String(url).includes('/rules/')) {
            return new Response('groups:\n  - name: torghut-ws.rules\n', { status: 200 })
          }
          return new Response('kube_service_info{namespace="jangar",service="jangar"} 1\n', { status: 200 })
        }) as typeof fetch,
        runCommand: async (_cmd, args) => {
          if (args[0] === 'get' && args[1] === 'application') {
            const name = args[2]
            if (
              name === 'root' ||
              name === 'kargo-delivery' ||
              name === 'observability' ||
              name === 'jangar' ||
              name === 'torghut'
            ) {
              return ok(JSON.stringify(healthyApp(name, rev)))
            }
            return notFound(name ?? 'app')
          }
          if (args[0] === 'get' && args[1] === 'namespace' && args[2] === 'symphony-release') {
            return notFound('symphony-release')
          }
          if (args[0] === 'get' && args[1] === 'deployments,replicasets,pods') {
            return ok(JSON.stringify({ items: [{ kind: 'Deployment', metadata: { name: 'jangar' } }] }))
          }
          return ok('')
        },
      },
    )

    expect(report).toMatchObject({
      mode: 'retired',
      pendingManualRootSync: false,
      symphonyReleaseNamespace: 'NotFound',
      workloadsInJangarAndTorghut: 0,
      mimirSymphonyFleetRulesPresent: false,
      ksmSymphonySeriesCount: 0,
    })
  })
})
