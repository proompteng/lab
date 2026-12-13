import { readFileSync } from 'node:fs'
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
  }
  spec?: Record<string, any>
}

const renderKustomize = (appDir: string): RenderedManifest[] => {
  const result = Bun.spawnSync(['kustomize', 'build', appDir], { cwd: root })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  return YAML.parseAllDocuments(result.stdout.toString())
    .map((document) => {
      expect(document.errors, `${appDir} rendered invalid YAML`).toEqual([])
      return document.toJSON() as RenderedManifest
    })
    .filter(Boolean)
}

const findSingle = (manifests: RenderedManifest[], kind: string, name: string): RenderedManifest => {
  const matches = manifests.filter((manifest) => manifest.kind === kind && manifest.metadata?.name === name)
  expect(matches, `${kind}/${name}`).toHaveLength(1)
  return matches[0]!
}

describe('reversible GitOps shutdown of production Symphony runtimes', () => {
  it.each([
    {
      name: 'symphony',
      overlayDir: 'argocd/applications/symphony',
      deploymentName: 'symphony',
      pvcName: 'symphony-workspace',
      pvcStorage: '50Gi',
      storageClassName: 'rook-ceph-block',
      serviceAccountName: 'symphony',
      linearSecretName: 'symphony-linear-api-key',
      leaseName: 'symphony-leader',
      clusterRoleName: 'symphony-target-argocd',
      workflowConfigMapPrefix: 'symphony-workflow-',
    },
    {
      name: 'symphony-jangar',
      overlayDir: 'argocd/applications/symphony-jangar',
      deploymentName: 'symphony-jangar',
      pvcName: 'symphony-workspace-jangar',
      pvcStorage: '20Gi',
      storageClassName: undefined,
      serviceAccountName: 'symphony-jangar',
      linearSecretName: 'symphony-linear-api-key-jangar',
      leaseName: 'symphony-jangar-leader',
      clusterRoleName: 'symphony-target-argocd-jangar',
      workflowConfigMapPrefix: 'symphony-workflow-jangar-',
    },
  ])(
    'renders $name with desired zero replicas while preserving PVC, secrets, RBAC, and service identity',
    ({
      overlayDir,
      deploymentName,
      pvcName,
      pvcStorage,
      storageClassName,
      serviceAccountName,
      linearSecretName,
      leaseName,
      clusterRoleName,
      workflowConfigMapPrefix,
    }) => {
      const manifests = renderKustomize(overlayDir)

      const deployments = manifests.filter((manifest) => manifest.kind === 'Deployment')
      expect(deployments).toHaveLength(1)

      const deployment = findSingle(manifests, 'Deployment', deploymentName)
      expect(deployment.metadata?.namespace).toBe('jangar')
      expect(deployment.spec?.replicas).toBe(0)
      expect(deployment.spec?.template?.spec?.serviceAccountName).toBe(serviceAccountName)

      const containers = deployment.spec?.template?.spec?.containers as Array<Record<string, any>>
      const symphonyContainer = containers.find((container) => container.name === 'symphony')
      expect(symphonyContainer?.image).toMatch(
        /^registry\.ide-newton\.ts\.net\/lab\/symphony(?::[^@]+)?@sha256:[0-9a-f]{64}$/,
      )

      const env = symphonyContainer?.env as Array<Record<string, any>>
      expect(env.find((entry) => entry.name === 'LINEAR_API_KEY')).toMatchObject({
        valueFrom: { secretKeyRef: { name: linearSecretName, key: 'LINEAR_API_KEY' } },
      })
      expect(env.find((entry) => entry.name === 'SYMPHONY_LEADER_ELECTION_LEASE_NAME')).toMatchObject({
        value: leaseName,
      })

      const volumes = deployment.spec?.template?.spec?.volumes as Array<Record<string, any>>
      expect(volumes.find((volume) => volume.name === 'workspace')).toEqual({
        name: 'workspace',
        persistentVolumeClaim: { claimName: pvcName },
      })
      expect(volumes.find((volume) => volume.name === 'codex-auth')).toEqual({
        name: 'codex-auth',
        secret: { secretName: 'codex-auth' },
      })

      const pvc = findSingle(manifests, 'PersistentVolumeClaim', pvcName)
      expect(pvc.metadata?.namespace).toBe('jangar')
      expect(pvc.spec?.accessModes).toEqual(['ReadWriteOnce'])
      expect(pvc.spec?.resources?.requests?.storage).toBe(pvcStorage)
      if (storageClassName) {
        expect(pvc.spec?.storageClassName).toBe(storageClassName)
      }

      const service = findSingle(manifests, 'Service', deploymentName)
      expect(service.metadata?.namespace).toBe('jangar')
      expect(service.spec?.ports?.[0]?.port).toBe(8080)

      expect(findSingle(manifests, 'ServiceAccount', serviceAccountName).metadata?.namespace).toBe('jangar')
      expect(findSingle(manifests, 'Role', serviceAccountName).metadata?.namespace).toBe('jangar')
      expect(findSingle(manifests, 'RoleBinding', serviceAccountName).metadata?.namespace).toBe('jangar')
      expect(findSingle(manifests, 'SealedSecret', linearSecretName).metadata?.namespace).toBe('jangar')
      expect(findSingle(manifests, 'ClusterRole', clusterRoleName).metadata?.namespace).toBeUndefined()
      expect(findSingle(manifests, 'ClusterRoleBinding', clusterRoleName).metadata?.namespace).toBeUndefined()

      const workflowConfigMaps = manifests.filter(
        (manifest) => manifest.kind === 'ConfigMap' && manifest.metadata?.name?.startsWith(workflowConfigMapPrefix),
      )
      expect(workflowConfigMaps).toHaveLength(1)
    },
  )

  it('keeps zero-replica overrides in the owning overlays so base defaults and rollback remain intact', () => {
    const baseDeployment = YAML.parse(
      readRepoFile('argocd/applications/symphony-base/deployment.yaml'),
    ) as RenderedManifest
    const symphonyPatch = YAML.parse(
      readRepoFile('argocd/applications/symphony/deployment.patch.yaml'),
    ) as RenderedManifest
    const jangarPatch = YAML.parse(
      readRepoFile('argocd/applications/symphony-jangar/deployment.patch.yaml'),
    ) as RenderedManifest

    expect(baseDeployment.spec?.replicas).toBe(1)
    expect(symphonyPatch.spec?.replicas).toBe(0)
    expect(jangarPatch.spec?.replicas).toBe(0)
  })

  it('keeps Argo CD ownership, Kargo promotion continuity, inactive-endpoint verification, and unchanged RBAC', () => {
    const product = YAML.parse(readRepoFile('argocd/applicationsets/product.yaml')) as Record<string, any>
    expect(product.spec.syncPolicy.preserveResourcesOnDeletion).toBe(true)

    const elements = product.spec.generators[0].matrix.generators[1].list.elements as Array<Record<string, any>>
    for (const appName of ['symphony', 'symphony-jangar']) {
      expect(elements.find((element) => element.name === appName)).toMatchObject({
        name: appName,
        path: `argocd/applications/${appName}`,
        namespace: 'jangar',
        targetRevision: 'kargo/symphony',
        automation: 'auto',
        enabled: 'true',
        annotations: {
          'kargo.akuity.io/authorized-stage': 'symphony-release:symphony',
        },
      })
    }

    const stages = YAML.parseAllDocuments(readRepoFile('argocd/applications/kargo/stages.yaml')).map((doc) =>
      doc.toJSON(),
    ) as RenderedManifest[]
    const symphonyStage = stages.find((stage) => stage.kind === 'Stage' && stage.metadata?.name === 'symphony')
    expect(symphonyStage).toBeDefined()
    expect(symphonyStage?.spec?.verification).toEqual({
      analysisTemplates: [{ name: 'kargo-http-inactive-smoke', kind: 'ClusterAnalysisTemplate' }],
      args: [
        {
          name: 'urls',
          value:
            'http://symphony.jangar.svc.cluster.local:8080/livez http://symphony-jangar.jangar.svc.cluster.local:8080/livez',
        },
      ],
    })

    const smokeRbac = YAML.parseAllDocuments(readRepoFile('argocd/applications/kargo/smoke-rbac.yaml')).map((doc) =>
      doc.toJSON(),
    ) as RenderedManifest[]
    expect(smokeRbac.some((manifest) => manifest.metadata?.namespace === 'symphony-release')).toBe(false)
  })
})
