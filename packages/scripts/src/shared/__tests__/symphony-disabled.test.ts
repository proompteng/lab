import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'bun:test'
import YAML from 'yaml'

const root = resolve(import.meta.dir, '../../../../..')
const readRepoFile = (relativePath: string) => readFileSync(resolve(root, relativePath), 'utf8')

type RenderedManifest = {
  apiVersion?: string
  kind?: string
  metadata?: {
    name?: string
    namespace?: string
    labels?: Record<string, string>
    annotations?: Record<string, string>
  }
  spec?: Record<string, any>
}

describe('staged GitOps retirement of Symphony and Symphony-Jangar', () => {
  it.each([
    {
      name: 'symphony',
      overlayDir: 'argocd/applications/symphony',
      pvcName: 'symphony-workspace',
      pvcStorage: '50Gi',
      storageClassName: 'rook-ceph-block',
    },
    {
      name: 'symphony-jangar',
      overlayDir: 'argocd/applications/symphony-jangar',
      pvcName: 'symphony-workspace-jangar',
      pvcStorage: '20Gi',
      storageClassName: undefined,
    },
  ])(
    'prunes all $name runtime resources while protecting the retained PVC with Prune=false,Delete=false',
    ({ name, overlayDir, pvcName, pvcStorage, storageClassName }) => {
      const kustomization = YAML.parse(readRepoFile(`${overlayDir}/kustomization.yaml`)) as {
        namespace?: string
        resources?: string[]
        patches?: unknown
        configMapGenerator?: unknown
        images?: unknown
      }
      expect(kustomization.namespace).toBe('jangar')
      expect(kustomization.resources).toEqual(['pvc.yaml'])
      expect(kustomization.patches).toBeUndefined()
      expect(kustomization.configMapGenerator).toBeUndefined()
      expect(kustomization.images).toBeUndefined()

      const pvc = YAML.parse(readRepoFile(`${overlayDir}/pvc.yaml`)) as RenderedManifest
      expect(pvc.kind).toBe('PersistentVolumeClaim')
      expect(pvc.metadata).toEqual({
        name: pvcName,
        namespace: 'jangar',
        labels: {
          'app.kubernetes.io/name': name,
          'app.kubernetes.io/part-of': 'lab',
        },
        annotations: {
          'argocd.argoproj.io/sync-options': 'Prune=false,Delete=false',
        },
      })
      expect(pvc.spec?.accessModes).toEqual(['ReadWriteOnce'])
      expect(pvc.spec?.resources?.requests?.storage).toBe(pvcStorage)
      expect(pvc.spec?.storageClassName).toBe(storageClassName)
    },
  )

  it('promotes PVC-only pruning overlays via git-only Kargo stage while retiring runtime alerts, scrapes, and symphony-torghut/base', () => {
    expect(existsSync(resolve(root, 'argocd/applications/symphony-base'))).toBe(false)
    expect(existsSync(resolve(root, 'argocd/applications/symphony-torghut'))).toBe(false)

    const product = YAML.parse(readRepoFile('argocd/applicationsets/product.yaml')) as Record<string, any>
    expect(product.spec.syncPolicy.preserveResourcesOnDeletion).toBe(true)

    const elements = product.spec.generators[0].matrix.generators[1].list.elements as Array<Record<string, any>>
    expect(elements.some((element) => element.name === 'symphony-torghut')).toBe(false)
    for (const appName of ['symphony', 'symphony-jangar']) {
      const element = elements.find((candidate) => candidate.name === appName)
      expect(element).toMatchObject({
        name: appName,
        path: `argocd/applications/${appName}`,
        namespace: 'jangar',
        targetRevision: 'kargo/symphony',
        annotations: {
          'kargo.akuity.io/authorized-stage': 'symphony-release:symphony',
        },
        automation: 'auto',
        enabled: 'true',
      })
    }

    expect(readRepoFile('argocd/applications/kargo/smoke-verification.yaml')).not.toContain('kargo-http-inactive-smoke')
    expect(readRepoFile('argocd/applications/kargo/warehouses.yaml')).not.toContain(
      'registry.ide-newton.ts.net/lab/symphony',
    )
    expect(readRepoFile('argocd/applications/observability/graf-mimir-rules.yaml').toLowerCase()).not.toContain(
      'symphony',
    )
    expect(existsSync(resolve(root, 'argocd/applications/observability/tests/symphony-fleet-alerts.yaml'))).toBe(false)
    expect(readRepoFile('argocd/applications/jangar/alloy-configmap.yaml').toLowerCase()).not.toContain('symphony')
    expect(readRepoFile('argocd/applications/torghut/alloy-configmap.yaml').toLowerCase()).not.toContain('symphony')
    expect(existsSync(resolve(root, 'services/symphony/src/index.ts'))).toBe(true)
  })
})
